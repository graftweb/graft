// Joint session history with a cross-site, sandboxed app frame: what each engine does (README.md).
// The tests record observations in results/<browser>.jsonl rather than assert; report.mjs makes the matrix.
import { test, expect, type Page, type Frame } from "@playwright/test";
import { appendFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const port = Number(process.env.PORT ?? 4410);
const H = "http://localhost:" + port;
const A = "http://127.0.0.1:" + port;
const results = fileURLToPath(new URL("./results/", import.meta.url));

/* eslint-disable @typescript-eslint/no-explicit-any */
type Ev = Record<string, any>;
let obs: Record<string, unknown> = {};
let repeated = new Set<string>();
/** Records an observation; a key noted again collects its values in a list. */
const note = (k: string, v: unknown) => {
  if (!(k in obs)) obs[k] = v;
  else { obs[k] = [...(repeated.has(k) ? (obs[k] as unknown[]) : [obs[k]]), v]; repeated.add(k); }
};
test.beforeEach(() => { obs = {}; repeated = new Set(); });
test.afterEach(({}, info) => {
  mkdirSync(results, { recursive: true });
  appendFileSync(results + info.project.name + ".jsonl", JSON.stringify({ test: info.title, status: info.status, error: info.error?.message?.split("\n")[0], obs }) + "\n");
});

const settle = (page: Page, ms = 400) => page.waitForTimeout(ms);
const path = (u: string) => { const x = new URL(u); return x.pathname + x.search + x.hash; };
const hlen = (page: Page) => page.evaluate(() => history.length).catch(() => null);
const hostLog = (page: Page): Promise<Ev[]> => page.evaluate(() => ((window as any).HL ?? []) as Ev[]).catch(() => []);
const app = (page: Page): Frame | undefined => page.frames().find((f) => f !== page.mainFrame() && f.url().startsWith(A));
const appUrl = async (page: Page) => { const f = app(page); return f ? f.evaluate(() => location.pathname + location.search + location.hash).catch(() => null) : null; };
const loads = async (page: Page) => (await hostLog(page)).filter((e) => e.from === "app" && e.t === "load");
async function waitLoads(page: Page, n: number) {
  await expect.poll(async () => (await loads(page)).length, { timeout: 8000 }).toBeGreaterThanOrEqual(n);
  await settle(page, 200);
}
/** The state: top URL, joint history length, app frame URL, and how many app documents loaded so far. */
async function snap(page: Page) {
  return { top: path(page.url()), len: await hlen(page), app: await appUrl(page), docs: (await loads(page)).length };
}
/** /start, then the host with the app at appPath: the host's entry has one entry before it. */
async function open(page: Page, appPath = "/a/", extra = "") {
  await page.goto(H + "/start");
  await page.goto(H + "/h/?app=" + encodeURIComponent(appPath) + extra);
  await waitLoads(page, 1);
}
/** Run fn and return the events (host's and app's) it caused, and the state after. */
async function step(page: Page, fn: () => Promise<unknown>, ms = 500) {
  const n = (await hostLog(page)).length;
  await fn();
  await settle(page, ms);
  const events = (await hostLog(page)).slice(n).map((e) => {
    const who = e.from === "app" ? "app" : "host";
    let s = who + ":" + e.t.replace(/^host-/, "");
    if (e.t === "popstate" || e.t === "host-popstate") s += "(" + JSON.stringify(e.state) + (e.trusted === false ? ",synthetic" : "") + ")";
    if (e.t === "navigate") s += "(" + e.type + (e.did ? "," + e.did : "") + ")";
    if (e.t === "pageshow" || e.t === "host-pageshow" || e.t === "pagehide") s += "(persisted=" + e.persisted + ")";
    return s;
  });
  const runs: string[] = [];
  for (let i = 0; i < events.length; ) {
    let j = i;
    while (j < events.length && events[j] === events[i]) j++;
    runs.push(events[i] + (j - i > 1 ? " x" + (j - i) : ""));
    i = j;
  }
  return { ...(await snap(page)), events: runs };
}
const topBack = (page: Page, n = 1) => () => page.evaluate((k) => history.go(-k), n).catch(() => undefined);
const inApp = (page: Page, fn: (arg: any) => unknown, arg?: unknown) => () => app(page)!.evaluate(fn, arg).catch((e) => "error: " + e.message.split("\n")[0]);
const inHost = (page: Page, fn: (arg: any) => unknown, arg?: unknown) => () => page.evaluate(fn, arg);

test("q1 iframe pushState/replaceState and top-level history.back()", async ({ page }) => {
  await open(page);
  const L0 = await hlen(page);
  const s1 = await step(page, inApp(page, () => history.pushState({ n: 1 }, "", "/a/p1")));
  const s2 = await step(page, inApp(page, () => history.replaceState({ n: 2 }, "", "/a/p1r")));
  const s3 = await step(page, inApp(page, () => history.pushState({ n: 3 }, "", "/a/p2")));
  note("pushState adds", s1.len! - L0!);
  note("replaceState adds", s2.len! - s1.len!);
  note("frame history.length equals top", (await app(page)!.evaluate(() => history.length)) === s3.len);
  const backs = [];
  for (let i = 0; i < 4; i++) backs.push(await step(page, topBack(page)));
  note("top history.back() x4", backs);
});

test("q1 iframe pushState and page.goBack()/goForward() (browser traversal)", async ({ page }) => {
  await open(page);
  await step(page, inApp(page, () => history.pushState({ n: 1 }, "", "/a/p1")));
  await step(page, inApp(page, () => history.pushState({ n: 2 }, "", "/a/p2")));
  const out = [];
  for (let i = 0; i < 3; i++) out.push(await step(page, () => page.goBack({ timeout: 3000 }).catch((e) => e.message.split("\n")[0]), 600));
  out.push(await step(page, () => page.goForward({ timeout: 3000 }).catch((e) => e.message.split("\n")[0]), 600));
  note("goBack x3, goForward", out);
});

const kinds: Record<string, (page: Page) => () => Promise<unknown>> = {
  "location.hash = 'x'": (p) => inApp(p, () => { location.hash = "x"; }),
  "click <a href=#x>": (p) => () => app(p)!.click("#hash"),
  "location.assign('/a/assigned')": (p) => inApp(p, () => location.assign("/a/assigned")),
  "location.assign(same URL)": (p) => inApp(p, () => location.assign(location.href)),
  "click <a href=/a/linked>": (p) => () => app(p)!.click("#link"),
  "form GET submit": (p) => () => app(p)!.click("#submit"),
  "location.replace('/a/replaced')": (p) => inApp(p, () => location.replace("/a/replaced")),
  "location.reload()": (p) => inApp(p, () => location.reload()),
  "host: iframe.src = new URL": (p) => inHost(p, (a) => { (document.getElementById("app") as HTMLIFrameElement).src = a + "/a/src2"; }, A),
  "host: iframe.src = same URL + #h": (p) => inHost(p, (a) => { (document.getElementById("app") as HTMLIFrameElement).src = a + "/a/#h"; }, A),
  "host: iframe.src = same URL": (p) => inHost(p, (a) => { (document.getElementById("app") as HTMLIFrameElement).src = a + "/a/"; }, A),
  "host: frames[0].location.href = new URL": (p) => inHost(p, (a) => { (window.frames[0] as any).location.href = a + "/a/loc2"; }, A),
  "host: frames[0].location.replace(new URL)": (p) => inHost(p, (a) => { (window.frames[0] as any).location.replace(a + "/a/loc3"); }, A),
};

for (const [name, run] of Object.entries(kinds)) {
  test("q2 entries: " + name, async ({ page }) => {
    await open(page);
    const before = await snap(page);
    const after = await step(page, run(page), 900);
    note("adds", after.len! - before.len!);
    note("new document", after.docs > before.docs);
    note("after", after);
    note("then top back()", await step(page, topBack(page), 900));
  });
}

const starts: Record<string, string> = {
  direct: "/a/deep",
  "/__graft/init?to= (location.replace)": "/__graft/init?to=" + encodeURIComponent("/a/deep"),
  "cold reload (location.reload)": "/c/deep",
};
for (const [name, src] of Object.entries(starts)) {
  test("q2 cold start: " + name, async ({ page }) => {
    await page.goto(H + "/start");
    await page.goto(H + "/h/");
    await settle(page, 1200); // after the host's load event: a frame inserted late
    const L0 = await hlen(page);
    await page.evaluate((s) => (window as any).mount(s), src);
    await waitLoads(page, src.startsWith("/c/") ? 2 : 1);
    await settle(page, 600);
    const s = await snap(page);
    note("adds (frame inserted after load)", s.len! - L0!);
    note("state", s);
    await page.goto(H + "/start");
    await page.goto(H + "/h/?app=" + encodeURIComponent(src.replace("deep", "deep2")));
    await waitLoads(page, src.startsWith("/c/") ? 2 : 1);
    await settle(page, 600);
    note("adds (frame in the host's markup at load)", (await hlen(page))! - L0! - 2);
    note("then top back()", await step(page, topBack(page), 900));
  });
}

test("q3 history.back()/go(-n) in the frame with no frame entries", async ({ page }) => {
  await open(page);
  note("frame history.back()", await step(page, inApp(page, () => history.back()), 1200));
});

test("q3 history.go(-2) in the frame with one frame entry", async ({ page }) => {
  await open(page);
  await step(page, inApp(page, () => history.pushState(null, "", "/a/p1")));
  note("frame history.go(-2)", await step(page, inApp(page, () => history.go(-2)), 1200));
});

test("q3 frame history.back() over a host pushState entry", async ({ page }) => {
  await open(page);
  await step(page, inHost(page, () => history.pushState({ host: 1 }, "", "/h/x" + location.search)));
  note("frame history.back()", await step(page, inApp(page, () => history.back()), 1200));
  note("frame history.forward()", await step(page, inApp(page, () => history.forward()), 1200));
});

test("q3 frame history.back() with allow-top-navigation absent vs present", async ({ page }) => {
  await open(page, "/a/", "&sandbox=" + encodeURIComponent("allow-scripts allow-same-origin allow-forms allow-top-navigation"));
  note("frame history.back() with allow-top-navigation", await step(page, inApp(page, () => history.back()), 1200));
});

test("q4 removing the frame with unconsumed frame entries", async ({ page }) => {
  await open(page);
  await step(page, inApp(page, () => history.pushState({ n: 1 }, "", "/a/p1")));
  const s = await step(page, inApp(page, () => history.pushState({ n: 2 }, "", "/a/p2")));
  const r = await step(page, inHost(page, () => (window as any).unmount()));
  note("length before/after removal", [s.len, r.len]);
  const backs = [];
  for (let i = 0; i < 3; i++) backs.push(await step(page, topBack(page), 700));
  note("top back() x3 after removal", backs);
});

test("q4 removing the frame, mounting a new one, then back", async ({ page }) => {
  await open(page);
  await step(page, inApp(page, () => history.pushState({ n: 1 }, "", "/a/p1")));
  await step(page, inApp(page, () => history.pushState({ n: 2 }, "", "/a/p2")));
  await step(page, inHost(page, () => { (window as any).unmount(); (window as any).mount("/a/again"); }));
  await waitLoads(page, 2);
  note("after remount", await snap(page));
  const backs = [];
  for (let i = 0; i < 3; i++) backs.push(await step(page, topBack(page), 700));
  note("top back() x3", backs);
});

for (const how of ["appendChild", "moveBefore"]) {
  test("q4 moving the frame with frame entries: " + how, async ({ page }) => {
    await open(page);
    await step(page, inApp(page, () => history.pushState({ n: 1 }, "", "/a/p1")));
    note("moveBefore supported", await page.evaluate(() => "moveBefore" in Element.prototype));
    const m = await step(page, inHost(page, (h) => {
      const box = document.createElement("div");
      document.body.prepend(box);
      const f = document.getElementById("app")!;
      if (h === "moveBefore" && "moveBefore" in box) (box as any).moveBefore(f, null);
      else box.appendChild(f);
    }, how), 900);
    note("after the move", m);
    note("top back()", await step(page, topBack(page), 700));
    note("top back()", await step(page, topBack(page), 700));
  });
}

/** Host pushState + app replaceState; on the host's popstate, the host sends the route and the app replaceStates and dispatches a PopStateEvent. */
async function hostOwned(page: Page) {
  await page.evaluate(() => {
    (window as any).onHostPop = (e: PopStateEvent) =>
      (window as any).post({ type: "route", route: e.state?.route ?? "/a/", state: e.state?.appState ?? null });
  });
}
const go = (page: Page, i: number) => async () => {
  await page.evaluate((k) => history.pushState({ route: "/a/p" + k, appState: { i: k } }, "", "/h/p" + k + location.search), i);
  await app(page)!.evaluate((k) => history.replaceState({ i: k }, "", "/a/p" + k), i);
};
const latency = async (page: Page) => {
  const l = await hostLog(page);
  const out: number[] = [];
  l.forEach((e, i) => {
    if (e.t !== "host-popstate") return;
    const r = l.slice(i).find((x) => x.from === "app" && x.t === "routed");
    if (r) out.push(Math.round((r.ts - e.ts) * 10) / 10);
  });
  return out;
};

test("q5 host pushState + frame replaceState, host-driven popstate", async ({ page }) => {
  await open(page);
  await hostOwned(page);
  const L0 = await hlen(page);
  for (let i = 1; i <= 3; i++) await step(page, go(page, i));
  note("adds for 3 routes", (await hlen(page))! - L0!);
  note("back", await step(page, topBack(page)));
  note("back", await step(page, topBack(page)));
  note("forward", await step(page, () => page.evaluate(() => history.forward())));
  note("go(-2) in one traversal", await step(page, topBack(page, 2)));
  note("go(+2)", await step(page, () => page.evaluate(() => history.go(2))));
  note("host popstate -> app routed latency ms", await latency(page));
  note("3 x back() in one task (from /h/p2)", await step(page, () => page.evaluate(() => { history.back(); history.back(); history.back(); }), 1200));
  note("back to before the host", await step(page, topBack(page), 1000));
});

test("q5 host-owned history with page.goBack()/goForward()", async ({ page }) => {
  await open(page);
  await hostOwned(page);
  for (let i = 1; i <= 2; i++) await step(page, go(page, i));
  const out = [];
  out.push(await step(page, () => page.goBack({ timeout: 3000 }).catch((e) => e.message.split("\n")[0]), 600));
  out.push(await step(page, () => page.goBack({ timeout: 3000 }).catch((e) => e.message.split("\n")[0]), 600));
  out.push(await step(page, () => page.goForward({ timeout: 3000 }).catch((e) => e.message.split("\n")[0]), 600));
  note("goBack, goBack, goForward", out);
});

// Safari's Back skips entries that script added without a user gesture (safari.mjs q8); Playwright's goBack does
// not go through the browser's Back button logic, so here these only check that the steps work.
const gesture: Record<string, (page: Page) => () => Promise<unknown>> = {
  "script pushState in the host (no gesture)": (p) => inHost(p, () => history.pushState({ host: "script" }, "", "/h/script" + location.search)),
  "click in the host, host pushState": (p) => () => p.click("#hpush"),
  "script pushState in the frame (no gesture)": (p) => inApp(p, () => history.pushState({ g: 0 }, "", "/a/script")),
  "click in the frame, frame pushState": (p) => () => app(p)!.click("#push"),
  "click in the frame, host pushState at once": (p) => () => app(p)!.click("#ask"),
};
for (const [name, run] of Object.entries(gesture)) {
  test("q8 browser Back after: " + name, async ({ page }) => {
    await open(page);
    note("after", await step(page, run(page), 700));
    note("browser Back", await step(page, () => page.goBack({ timeout: 3000 }).catch((e) => e.message.split("\n")[0]), 900));
    note("browser Back", await step(page, () => page.goBack({ timeout: 3000 }).catch((e) => e.message.split("\n")[0]), 900));
  });
}

test("q6 Navigation API in the frame: availability and entries()", async ({ page }) => {
  await open(page);
  const f = app(page)!;
  note("host has navigation", await page.evaluate(() => "navigation" in window));
  note("frame has navigation", await f.evaluate(() => "navigation" in window));
  await step(page, inHost(page, () => history.pushState(null, "", "/h/x" + location.search)));
  await step(page, inApp(page, () => history.pushState(null, "", "/a/p1")));
  note("frame entries()/currentEntry.index", await f.evaluate(() => { const n = (window as any).navigation; return n ? { entries: n.entries().map((e: any) => new URL(e.url).pathname), index: n.currentEntry.index, canGoBack: n.canGoBack } : null; }));
  note("host entries()/currentEntry.index", await page.evaluate(() => { const n = (window as any).navigation; return n ? { entries: n.entries().map((e: any) => new URL(e.url).pathname), index: n.currentEntry.index, canGoBack: n.canGoBack } : null; }));
});

const navKinds: Record<string, (page: Page) => () => Promise<unknown>> = {
  "history.pushState": (p) => inApp(p, () => history.pushState(null, "", "/a/pushed")),
  "location.hash = 'x'": kinds["location.hash = 'x'"],
  "click <a href=#x>": kinds["click <a href=#x>"],
  "click <a href=/a/linked>": kinds["click <a href=/a/linked>"],
  "form GET submit": kinds["form GET submit"],
  "location.assign('/a/assigned')": kinds["location.assign('/a/assigned')"],
  "location.replace('/a/replaced')": kinds["location.replace('/a/replaced')"],
  "location.reload()": kinds["location.reload()"],
  "host: iframe.src = new URL": kinds["host: iframe.src = new URL"],
};
for (const mode of ["prevent", "redirect", "intercept"]) {
  for (const [name, run] of Object.entries(navKinds)) {
    test("q6 navigate " + mode + ": " + name, async ({ page }) => {
      await open(page);
      if (!(await app(page)!.evaluate(() => "navigation" in window))) { note("skipped", "no Navigation API"); return; }
      await app(page)!.evaluate((m) => sessionStorage.setItem("mode", m), mode);
      const before = await snap(page);
      const after = await step(page, run(page), 900);
      note("adds", after.len! - before.len!);
      note("new document", after.docs > before.docs);
      note("after", after);
    });
  }
}

test("q6 navigate on traversals: prevent a back into frame entries", async ({ page }) => {
  await open(page);
  if (!(await app(page)!.evaluate(() => "navigation" in window))) { note("skipped", "no Navigation API"); return; }
  await step(page, inApp(page, () => history.pushState(null, "", "/a/p1")));
  await app(page)!.evaluate(() => sessionStorage.setItem("mode", "prevent"));
  note("top history.back()", await step(page, topBack(page)));
  await app(page)!.evaluate(() => sessionStorage.removeItem("mode"));
  await step(page, inApp(page, () => history.pushState(null, "", "/a/p1")));
  await app(page)!.evaluate(() => sessionStorage.setItem("mode", "prevent"));
  note("frame history.back()", await step(page, inApp(page, () => history.back())));
  note("frame navigation.back()", await step(page, inApp(page, () => (window as any).navigation.back().finished.catch((e: any) => String(e)))));
});

test("q7 top reload with a frame pushState entry", async ({ page }) => {
  await open(page);
  await step(page, inApp(page, () => history.pushState({ n: 1 }, "", "/a/p1")));
  const s = await step(page, () => page.reload(), 1200);
  note("after reload (host markup src = /a/)", s);
  note("then back()", await step(page, topBack(page), 900));
  note("then back()", await step(page, topBack(page), 900));
});

test("q7 top reload after frame replaceState", async ({ page }) => {
  await open(page);
  await step(page, inApp(page, () => history.replaceState(null, "", "/a/r9")));
  note("after reload (host markup src = /a/)", await step(page, () => page.reload(), 1200));
});

test("q7 top reload with host-owned history (host URL encodes the route)", async ({ page }) => {
  await open(page);
  await page.evaluate(() => history.pushState({ route: "/a/p1" }, "", "/h/p1?app=" + encodeURIComponent("/a/p1")));
  await app(page)!.evaluate(() => history.replaceState(null, "", "/a/p1"));
  await page.evaluate(() => history.pushState({ route: "/a/p2" }, "", "/h/p2?app=" + encodeURIComponent("/a/p2-from-host-url")));
  await app(page)!.evaluate(() => history.replaceState(null, "", "/a/p2-from-frame"));
  const s = await step(page, () => page.reload(), 1200);
  note("after reload: frame shows the src the host set, or the frame's last URL?", s);
  await hostOwned(page);
  note("then back()", await step(page, topBack(page), 900));
});

test("q7 bfcache: leave the host and come back", async ({ page }) => {
  await open(page);
  await step(page, inApp(page, () => history.pushState({ n: 1 }, "", "/a/p1")));
  await page.goto(H + "/elsewhere");
  const s = await step(page, () => page.goBack(), 1500);
  note("after goBack to the host", s);
  note("host loads (2 = not from bfcache)", await page.evaluate(() => (window as any).hostLoads).catch(() => null));
  note("then back()", await step(page, topBack(page), 900));
});

test("q7 deep link in a fresh tab", async ({ page }) => {
  await page.goto(H + "/h/deep?app=" + encodeURIComponent("/__graft/init?to=/a/deep"));
  await waitLoads(page, 1);
  note("state", await snap(page));
});
