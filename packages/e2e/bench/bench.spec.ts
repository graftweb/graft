// Benchmarks of docs/design/02 §9.5, 03 §3.11 and 04 §SDK.8.7 (npm run bench; not part of CI).
// Every run writes bench/results/<browser>.json and .md.
import { expect, test, type Page } from "@playwright/test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";

declare const bench: any;

type Stats = { n: number; p50: number; p99: number; p999: number; max: number; mean: number; over10ms: number };
const r1 = (x: number) => Math.round(x * 10) / 10;
function stats(samples: number[]): Stats {
  const s = [...samples].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { n: s.length, p50: r(q(0.5)), p99: r(q(0.99)), p999: r(q(0.999)), max: r(s[s.length - 1]!), mean: r(s.reduce((a, b) => a + b, 0) / s.length), over10ms: s.filter((x) => x > 10).length };
}

/** The browsers under test (Linux /proc): proportional set size of all their processes in MiB, and how many. */
async function browserProcs(): Promise<{ pss: number; procs: number } | null> {
  try {
    let kb = 0;
    let procs = 0;
    for (const pid of await readdir("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      const cmd = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
      if (!/ms-playwright|pw-browsers/.test(cmd)) continue;
      const roll = await readFile(`/proc/${pid}/smaps_rollup`, "utf8").catch(() => "");
      const m = /^Pss:\s+(\d+) kB/m.exec(roll);
      if (m) {
        kb += Number(m[1]);
        procs++;
      }
    }
    return kb > 0 ? { pss: r1(kb / 1024), procs } : null;
  } catch {
    return null;
  }
}
const browserPss = async () => (await browserProcs())?.pss ?? null;

async function openHost(page: Page, storage: "page" | "worker" = "page", site: "app" | "shared" = "app") {
  await page.goto("/bench.html?storage=" + storage + "&site=" + site);
  await expect(page).toHaveTitle("bench ready", { timeout: 30_000 });
}

const out: Record<string, unknown> = {};
let browserName = "";

test.describe.configure({ mode: "serial" });

test.beforeEach(async ({ page, browserName: b }) => {
  browserName = b;
  page.on("pageerror", (e) => console.log("pageerror", e.message));
});

// First, before other tests leave processes behind.
test("memory: 1, 5, 10 and 20 apps, each app a site and all apps one site", async ({ browser }) => {
  out.browser = browserName;
  out.version = browser.version();
  const mem: Record<string, unknown> = {};
  for (const site of ["app", "shared"] as const) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await openHost(page, "page", site);
    await page.waitForTimeout(2000);
    const base = await browserProcs();
    const m: Record<string, unknown> = { baseMiB: base?.pss ?? null, baseProcs: base?.procs ?? null };
    let mounted = 0;
    for (const n of [1, 5, 10, 20]) {
      while (mounted < n) {
        const appId = "com.bench.m" + mounted;
        await page.evaluate((x) => bench.install(x), appId);
        await page.evaluate((x) => bench.mount(x), appId);
        mounted++;
      }
      await page.waitForTimeout(1500);
      const p = await browserProcs();
      m[n + " apps"] = p === null || base === null ? null : { totalMiB: p.pss, perAppMiB: r1((p.pss - base.pss) / n), procs: p.procs };
    }
    mem[site === "app" ? "sitePerApp" : "sharedSite"] = m;
    await context.close();
    // Let the processes of the closed context exit before the next base line.
    await new Promise((r) => setTimeout(r, 3000));
  }
  out.memory = mem;
});

test("startup: cold, warm and direct", async ({ page }) => {
  await openHost(page);
  out.hostReadyMs = r1(await page.evaluate(() => bench.hostReadyMs));
  const cold: unknown[] = [];
  const warm: unknown[] = [];
  const second: unknown[] = [];
  for (let i = 0; i < 3; i++) {
    const id = "com.bench.start" + i;
    await page.evaluate((a) => bench.install(a), id);
    const c = await page.evaluate((a) => bench.mount(a), id);
    const s = await page.evaluate((a) => bench.mount(a), id);
    await page.evaluate(() => bench.terminateAll());
    const w = await page.evaluate((a) => bench.mount(a), id);
    await page.evaluate(() => bench.terminateAll());
    cold.push(c);
    second.push(s);
    warm.push(w);
  }
  const phases = (list: any[]) => {
    const keys = ["frameCreated", "loaderConnected", "appConnected", "appReady"];
    const o: Record<string, number> = { totalMs: stats(list.map((x) => x.ms)).p50 };
    for (const k of keys) {
      const v = list.map((x) => x.timings[k]).filter((x) => typeof x === "number");
      if (v.length) o[k] = r1(stats(v).p50);
    }
    return o;
  };
  out.startup = { cold: phases(cold), secondInstance: phases(second), warmAfterTerminate: phases(warm) };
});

test("calls: round trips, with and without long tasks on the host", async ({ page }) => {
  await openHost(page);
  await page.evaluate(() => Promise.all([bench.install("com.bench.a"), bench.install("com.bench.b")]));
  const a = (await page.evaluate(() => bench.mount("com.bench.a"))).instanceId;
  await page.evaluate(() => bench.mount("com.bench.b"));
  const run = async (n: number) => ({
    hostToApp: stats(await page.evaluate(([id, k]) => bench.rttToApp(id, k), [a, n] as const)),
    appToHost: await page.evaluate(([id, k]) => bench.call(id, "bench.rttHost", k), [a, n] as const),
    appToHostToApp: await page.evaluate(([id, k]) => bench.call(id, "bench.rttApp", "com.bench.b", k), [a, n] as const),
  });
  const idle = await run(500);
  await page.evaluate(() => bench.longTasks(true));
  // Long enough that many samples meet a long task (each blocks the host's thread for 50 ms).
  const busy = await run(3000);
  await page.evaluate(() => bench.longTasks(false));
  out.calls = { idle, hostLongTasks50msEvery100ms: busy };
});

test("payloads: clone and transfer; a stream", async ({ page }) => {
  await openHost(page);
  await page.evaluate(() => bench.install("com.bench.p"));
  const id = (await page.evaluate(() => bench.mount("com.bench.p"))).instanceId;
  const sizes: Array<[string, number, number]> = [
    ["1KiB", 1024, 200],
    ["64KiB", 64 << 10, 100],
    ["1MiB", 1 << 20, 30],
    ["16MiB", 16 << 20, 5],
    ["64MiB", 64 << 20, 3],
  ];
  const payload: Record<string, unknown> = {};
  for (const [name, size, n] of sizes) payload[name] = await page.evaluate(([i, s, k]) => bench.call(i, "bench.payload", s, k), [id, size, n] as const);
  out.payloadAppToHost = payload;
  const heap0 = await page.evaluate(() => bench.memory());
  const st = await page.evaluate((i) => bench.call(i, "bench.stream", 256), id);
  const heap1 = await page.evaluate(() => bench.memory());
  out.portStream = { ...st, MBps: Math.round(((st.bytes / 1e6) / st.ms) * 1000), hostHeapDeltaMiB: heap0 === null ? null : r1((heap1 - heap0) / 1048576) };
});

test("events: awaitable chains and fire-and-forget", async ({ page }) => {
  await openHost(page);
  const chains: Record<string, unknown> = {};
  let mounted = 0;
  for (const k of [1, 2, 5, 10]) {
    while (mounted < k) {
      const appId = "com.bench.e" + mounted;
      await page.evaluate((x) => bench.install(x), appId);
      await page.evaluate(([x, p]) => bench.mount(x, p), [appId, 100 - mounted] as const);
      mounted++;
    }
    const r = await page.evaluate(() => bench.chain(50));
    chains[k + " segments"] = { ...stats(r.samples), payloadN: r.segments };
  }
  out.awaitableChain = chains;
  const t0 = Date.now();
  const emitMs = await page.evaluate(() => bench.ticks(10_000));
  let counts: Array<{ ticks: number; ms: number }> = [];
  for (let i = 0; i < 100; i++) {
    counts = await page.evaluate(() => bench.peekTicks());
    if (counts.every((c) => c.ticks >= 10_000)) break;
    await page.waitForTimeout(100);
  }
  out.fireAndForget10k = {
    hostEmitMs: r1(emitMs),
    subscribers: mounted,
    deliveredPerApp: counts.map((c) => c.ticks),
    lastDeliveredAfterMs: Date.now() - t0,
    appSpanMsP50: stats(counts.map((c) => c.ms)).p50,
  };
});

test("events: fire-and-forget fan-out to 1, 10 and 100 subscribers", async ({ page }) => {
  await openHost(page);
  const ids: string[] = [];
  for (let i = 0; i < 20; i++) {
    const appId = "com.bench.f" + i;
    await page.evaluate((x) => bench.install(x), appId);
    ids.push((await page.evaluate((x) => bench.mount(x), appId)).instanceId);
  }
  const n = 1000;
  const fan: Record<string, unknown> = {};
  // Subscribers over apps: 1 in one app, 1 in each of 10 apps, 5 in each of 20 apps.
  for (const [subs, apps, each] of [[1, 1, 1], [10, 10, 1], [100, 20, 5]] as const) {
    for (let i = 0; i < ids.length; i++) await page.evaluate(([id, k]) => bench.call(id, "bench.fanSubscribe", k), [ids[i]!, i < apps ? each : 0] as const);
    await page.evaluate(([k, e]) => bench.fan(k, e), [20, 20 * subs] as const);
    for (let i = 0; i < apps; i++) await page.evaluate(([id, k]) => bench.call(id, "bench.fanSubscribe", k), [ids[i]!, each] as const);
    const r = await page.evaluate(([k, e]) => bench.fan(k, e), [n, n * subs] as const);
    fan[subs + " subscribers"] = { apps, events: n, ...r, perEventUs: Math.round((r.deliveredMs / n) * 1000) };
  }
  out.fanOut = fan;
});

test("streams: PortStream windows 1, 4 and 16, throughput and peak memory", async ({ page }) => {
  await openHost(page);
  await page.evaluate(() => bench.install("com.bench.w"));
  const id = (await page.evaluate(() => bench.mount("com.bench.w"))).instanceId;
  const mib = 1024;
  const res: Record<string, unknown> = {};
  await page.evaluate(([i]) => bench.portStream(i, 64, 4), [id] as const);
  for (const window of [1, 4, 16]) {
    await page.waitForTimeout(1000);
    const base = await browserPss();
    let peak = base ?? 0;
    let running = true;
    const sampler = (async () => {
      while (running) {
        const p = await browserPss();
        if (p !== null && p > peak) peak = p;
        await new Promise((r) => setTimeout(r, 20));
      }
    })();
    const r = await page.evaluate(([i, m, w]) => bench.portStream(i, m, w), [id, mib, window] as const);
    running = false;
    await sampler;
    res["window " + window] = { ...r, MBps: Math.round(((r.bytes / 1e6) / r.ms) * 1000), browserPeakDeltaMiB: base === null ? null : r1(peak - base) };
  }
  out.portStreamWindows = { mib, ...res };
});

test("storage: small files and a large one, IndexedDB on the page and OPFS in the worker", async ({ browser }) => {
  const result: Record<string, unknown> = {};
  const small = browserName === "chromium" ? 10_000 : 3_000;
  for (const mode of ["page", "worker"] as const) {
    // A context each: a storage stays with the backend it was first opened with (docs/design/03 §3.4.2).
    const context = await browser.newContext();
    const page = await context.newPage();
    await openHost(page, mode);
    const info = await page.evaluate(() => bench.storageInfo());
    const appId = "com.bench.s" + mode;
    await page.evaluate((x) => bench.install(x), appId);
    const id = (await page.evaluate((x) => bench.mount(x), appId)).instanceId;
    result[mode] = {
      backend: info?.kind,
      small: await page.evaluate(([i, n]) => bench.call(i, "bench.storageSmall", n, 1024), [id, small] as const),
      large: await page.evaluate((i) => bench.call(i, "bench.storageLarge", 100), id),
    };
    await context.close();
  }
  out.storage = result;
});

test.afterAll(async () => {
  if (!browserName) return;
  const dir = new URL("./results/", import.meta.url);
  await mkdir(dir, { recursive: true });
  // A run of some tests (-g) updates their results and keeps the others'.
  const file = new URL(browserName + ".json", dir);
  const before = await readFile(file, "utf8").then((s) => JSON.parse(s) as Record<string, unknown>, () => ({}));
  const merged = { ...before, ...out };
  await writeFile(file, JSON.stringify(merged, null, 2) + "\n");
  await writeFile(new URL(browserName + ".md", dir), toMarkdown(merged));
  console.log("BENCH " + JSON.stringify(out));
});

function toMarkdown(o: any): string {
  const lines: string[] = [`## ${o.browser} ${o.version ?? ""}`, ""];
  const row = (...c: unknown[]) => lines.push("| " + c.map((x) => (x === undefined || x === null ? "—" : String(x))).join(" | ") + " |");
  if (o.startup) {
    lines.push("### Startup (ms, p50 of 3)", "");
    row("case", "frameCreated", "loaderConnected", "appConnected", "appReady", "total");
    row("---", "---", "---", "---", "---", "---");
    for (const [k, v] of Object.entries<any>(o.startup)) row(k, v.frameCreated, v.loaderConnected, v.appConnected, v.appReady, v.totalMs);
    lines.push("");
  }
  if (o.calls) {
    lines.push("### Round trips (ms: p50 / p99 / max, mean)", "");
    row("path", "idle", "host with 50 ms long tasks every 100 ms", "samples over 10 ms (busy)");
    row("---", "---", "---", "---");
    const f = (s: any) => `${s.p50} / ${s.p99} / ${s.max}, ${s.mean}`;
    for (const k of ["hostToApp", "appToHost", "appToHostToApp"]) row(k, f(o.calls.idle[k]), f(o.calls.hostLongTasks50msEvery100ms[k]), `${o.calls.hostLongTasks50msEvery100ms[k].over10ms} of ${o.calls.hostLongTasks50msEvery100ms[k].n}`);
    lines.push("");
  }
  if (o.payloadAppToHost) {
    lines.push("### App → host payloads (ms p50: clone / transfer)", "");
    row("size", "clone", "transfer");
    row("---", "---", "---");
    for (const [k, v] of Object.entries<any>(o.payloadAppToHost)) row(k, v.clone.p50, v.transfer.p50);
    lines.push("", `PortStream host → app: ${o.portStream?.bytes} bytes in ${o.portStream?.ms} ms (${o.portStream?.MBps} MB/s)`, "");
  }
  if (o.awaitableChain) {
    lines.push("### Awaitable event chain (ms p50 / p99)", "");
    row("segments", "p50", "p99");
    row("---", "---", "---");
    for (const [k, v] of Object.entries<any>(o.awaitableChain)) row(k, v.p50, v.p99);
    lines.push("", `10 000 fire-and-forget events to ${o.fireAndForget10k?.subscribers} apps: emit loop ${o.fireAndForget10k?.hostEmitMs} ms on the host, all delivered after ${o.fireAndForget10k?.lastDeliveredAfterMs} ms (each app: ${o.fireAndForget10k?.deliveredPerApp?.[0]} events over ${o.fireAndForget10k?.appSpanMsP50} ms)`, "");
  }
  if (o.storage) {
    lines.push("### Storage", "");
    row("where", "backend", "small files", "writes/s (32 in flight)", "sequential write ms", "read all ms", "list ms", "delete ms", "100 MiB write MB/s", "read MB/s", "blob() ms");
    row("---", "---", "---", "---", "---", "---", "---", "---", "---", "---", "---");
    for (const [k, v] of Object.entries<any>(o.storage)) row(k, v.backend, v.small.n + " × 1 KiB", v.small.writesPerSec, v.small.writeSeqMsEach, v.small.readMs, v.small.listMs, v.small.deleteMs, v.large.writeMBps, v.large.readMBps, v.large.blobMs);
    lines.push("");
  }
  if (o.fanOut) {
    lines.push("### Fire-and-forget fan-out (1000 events)", "");
    row("subscribers", "apps", "host emit loop ms", "all delivered ms", "µs per event");
    row("---", "---", "---", "---", "---");
    for (const [k, v] of Object.entries<any>(o.fanOut)) row(k, v.apps, v.emitMs, v.deliveredMs, v.perEventUs);
    lines.push("");
  }
  if (o.portStreamWindows) {
    lines.push(`### PortStream host → app, ${o.portStreamWindows.mib} MiB in 1 MiB chunks`, "");
    row("window", "MB/s", "browser PSS peak over base MiB");
    row("---", "---", "---");
    for (const w of [1, 4, 16]) {
      const v = o.portStreamWindows["window " + w];
      if (v) row(w, v.MBps, v.browserPeakDeltaMiB);
    }
    lines.push("");
  }
  if (o.memory) {
    lines.push("### Memory (PSS of all browser processes; MiB, per app MiB, processes)", "");
    row("apps", "each app a site", "all apps one site");
    row("---", "---", "---");
    const a = o.memory.sitePerApp ?? {};
    const b = o.memory.sharedSite ?? {};
    const c = (x: any) => (x ? `${x.totalMiB}, ${x.perAppMiB}, ${x.procs}` : "—");
    row(0, a.baseMiB === undefined ? "—" : `${a.baseMiB}, —, ${a.baseProcs}`, b.baseMiB === undefined ? "—" : `${b.baseMiB}, —, ${b.baseProcs}`);
    for (const k of ["1 apps", "5 apps", "10 apps", "20 apps"]) row(k, c(a[k]), c(b[k]));
    lines.push("");
  }
  return lines.join("\n") + "\n";
}
