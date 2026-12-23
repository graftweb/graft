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

/** Proportional set size of every process of the browsers under test (Linux /proc), in MiB. */
async function browserPss(): Promise<number | null> {
  try {
    let kb = 0;
    for (const pid of await readdir("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      const cmd = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
      if (!/ms-playwright|pw-browsers/.test(cmd)) continue;
      const roll = await readFile(`/proc/${pid}/smaps_rollup`, "utf8").catch(() => "");
      const m = /^Pss:\s+(\d+) kB/m.exec(roll);
      if (m) kb += Number(m[1]);
    }
    return kb > 0 ? r1(kb / 1024) : null;
  } catch {
    return null;
  }
}

async function openHost(page: Page, storage: "page" | "worker" = "page") {
  await page.goto("/bench.html?storage=" + storage);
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
test("memory: 1, 5 and 10 apps", async ({ page, context }) => {
  out.browser = browserName;
  out.version = context.browser()?.version();
  await openHost(page);
  await page.waitForTimeout(2000);
  const base = await browserPss();
  const mem: Record<string, unknown> = { baseMiB: base };
  let mounted = 0;
  for (const n of [1, 5, 10]) {
    while (mounted < n) {
      const appId = "com.bench.m" + mounted;
      await page.evaluate((x) => bench.install(x), appId);
      await page.evaluate((x) => bench.mount(x), appId);
      mounted++;
    }
    await page.waitForTimeout(1500);
    const pss = await browserPss();
    mem[n + " apps"] = pss === null || base === null ? null : { totalMiB: pss, perAppMiB: r1((pss - base) / n) };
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
  if (o.memory) {
    lines.push("### Memory (PSS of all browser processes)", "");
    row("apps", "total MiB", "per app MiB");
    row("---", "---", "---");
    row(0, o.memory.baseMiB, "");
    for (const k of ["1 apps", "5 apps", "10 apps"]) row(k, o.memory[k]?.totalMiB, o.memory[k]?.perAppMiB);
    lines.push("");
  }
  return lines.join("\n") + "\n";
}
