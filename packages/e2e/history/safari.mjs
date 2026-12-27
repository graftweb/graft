#!/usr/bin/env node
// The joint session history experiments (history.spec.ts) in real Safari, through safaridriver (W3C WebDriver over
// HTTP; Node only, no dependencies). WebDriver's Back and Forward are the browser's own traversal, as the toolbar
// button is. Writes results/<label>.jsonl in the format of the Playwright run, so report.mjs puts it in the matrix.
//
//   node packages/e2e/history/safari.mjs                       # macOS Safari, results/safari.jsonl
//   node packages/e2e/history/safari.mjs --label ios-26 \
//     --capabilities '{"browserName":"safari","platformName":"iOS","safari:useSimulator":true,"safari:deviceUDID":"<udid>"}'
//
// Options: --label <name>, --port <n> (the test server, default 4411), --driver <url> (a driver already running),
// --driver-cmd <path> and --capabilities '<alwaysMatch JSON>' (another W3C driver), --only/--skip <substring of test names>.
// Setup (once): safaridriver --enable, and Safari > Settings > Developer > "Allow remote automation" (packages/e2e/safari/README.md).
import { spawn } from "node:child_process";
import { mkdirSync, appendFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf("--" + name); return i < 0 ? def : argv[i + 1]; };
const label = opt("label", "safari");
const port = Number(opt("port", "4411"));
const only = opt("only", "");
const skip = opt("skip", "");
const H = "http://localhost:" + port;
const A = "http://127.0.0.1:" + port;
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const out = here("./results/" + label + ".jsonl");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
process.on("exit", () => { for (const c of children) c.kill(); });
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

async function waitFor(url, ms) {
  const end = Date.now() + ms;
  for (;;) {
    try { await fetch(url); return; } catch (e) { if (Date.now() > end) throw new Error("nothing answers at " + url + ": " + e.message); await sleep(200); }
  }
}

// ---------------------------------------------------------------- WebDriver

const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";
let base;
async function wd(method, path, body, timeoutMs = 20000) {
  const r = await fetch(base + path, {
    method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await r.json();
  if (j.value && j.value.error) throw new Error(j.value.error + ": " + j.value.message);
  return j.value;
}
const S = (p) => "/session/" + session + p;
let session;
const exec = (script, args = []) => wd("POST", S("/execute/sync"), { script, args });
const execAsync = (script, args = []) => wd("POST", S("/execute/async"), { script, args });
const top = () => wd("POST", S("/frame"), { id: null });
async function toFrame() {
  await top();
  const el = await wd("POST", S("/element"), { using: "css selector", value: "#app" });
  await wd("POST", S("/frame"), { id: el });
}
async function inFrame(fn) { try { await toFrame(); return await fn(); } finally { await top().catch(() => undefined); } }

// ---------------------------------------------------------------- the helpers of history.spec.ts

let obs = {};
let repeated = new Set();
/** Records an observation; a key noted again collects its values in a list. */
const note = (k, v) => {
  if (!(k in obs)) obs[k] = v;
  else { obs[k] = [...(repeated.has(k) ? obs[k] : [obs[k]]), v]; repeated.add(k); }
};
const settle = (ms = 400) => sleep(ms);
const path = (u) => { const x = new URL(u); return x.pathname + x.search + x.hash; };
const url = async () => path(await wd("GET", S("/url")));
const hlen = () => exec("return history.length").catch(() => null);
const hostLog = () => exec("return window.HL || []").catch(() => []);
const appUrl = () => inFrame(() => exec("return location.pathname + location.search + location.hash")).catch(() => null);
const loads = async () => (await hostLog()).filter((e) => e.from === "app" && e.t === "load");
async function waitLoads(n) {
  const end = Date.now() + 8000;
  while ((await loads()).length < n) { if (Date.now() > end) throw new Error("the app did not load " + n + " times"); await sleep(100); }
  await settle(200);
}
async function snap() { return { top: await url(), len: await hlen(), app: await appUrl(), docs: (await loads()).length }; }
async function open(appPath = "/a/", extra = "") {
  await wd("POST", S("/url"), { url: H + "/start" });
  await wd("POST", S("/url"), { url: H + "/h/?app=" + encodeURIComponent(appPath) + extra });
  await waitLoads(1);
}
async function step(fn, ms = 500) {
  const n = (await hostLog()).length;
  await fn();
  await settle(ms);
  const events = (await hostLog()).slice(n).map((e) => {
    let s = (e.from === "app" ? "app" : "host") + ":" + e.t.replace(/^host-/, "");
    if (e.t === "popstate" || e.t === "host-popstate") s += "(" + JSON.stringify(e.state) + (e.trusted === false ? ",synthetic" : "") + ")";
    if (e.t === "navigate") s += "(" + e.type + (e.did ? "," + e.did : "") + ")";
    if (e.t === "pageshow" || e.t === "host-pageshow" || e.t === "pagehide") s += "(persisted=" + e.persisted + ")";
    return s;
  });
  const runs = [];
  for (let i = 0; i < events.length; ) { let j = i; while (j < events.length && events[j] === events[i]) j++; runs.push(events[i] + (j - i > 1 ? " x" + (j - i) : "")); i = j; }
  return { ...(await snap()), events: runs };
}
const topBack = (n = 1) => () => exec("history.go(-arguments[0])", [n]).catch(() => undefined);
const inApp = (src, args = []) => () => inFrame(() => exec(src, args)).catch((e) => "error: " + e.message);
const inHost = (src, args = []) => () => exec(src, args);
const click = (sel) => () => inFrame(async () => { const el = await wd("POST", S("/element"), { using: "css selector", value: sel }); await wd("POST", S("/element/" + el[ELEMENT] + "/click"), {}); });
// safaridriver's Back and Forward wait for a page load: one that only traverses the frame's entries never answers.
const browserBack = () => wd("POST", S("/back"), {}, 4000).catch((e) => e.message);
const browserForward = () => wd("POST", S("/forward"), {}, 4000).catch((e) => e.message);

// ---------------------------------------------------------------- the experiments (the same names as history.spec.ts)

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("q1 iframe pushState/replaceState and top-level history.back()", async () => {
  await open();
  const L0 = await hlen();
  const s1 = await step(inApp("history.pushState({ n: 1 }, '', '/a/p1')"));
  const s2 = await step(inApp("history.replaceState({ n: 2 }, '', '/a/p1r')"));
  const s3 = await step(inApp("history.pushState({ n: 3 }, '', '/a/p2')"));
  note("pushState adds", s1.len - L0);
  note("replaceState adds", s2.len - s1.len);
  note("frame history.length equals top", (await inFrame(() => exec("return history.length"))) === s3.len);
  const backs = [];
  for (let i = 0; i < 4; i++) backs.push(await step(topBack()));
  note("top history.back() x4", backs);
});

test("q1 iframe pushState and page.goBack()/goForward() (browser traversal)", async () => {
  await open();
  await step(inApp("history.pushState({ n: 1 }, '', '/a/p1')"));
  await step(inApp("history.pushState({ n: 2 }, '', '/a/p2')"));
  const o = [];
  for (let i = 0; i < 3; i++) o.push(await step(browserBack, 800));
  o.push(await step(browserForward, 800));
  note("goBack x3, goForward", o);
});

const kinds = {
  "location.hash = 'x'": inApp("location.hash = 'x'"),
  "click <a href=#x>": click("#hash"),
  "location.assign('/a/assigned')": inApp("location.assign('/a/assigned')"),
  "click <a href=/a/linked>": click("#link"),
  "form GET submit": click("#submit"),
  "location.replace('/a/replaced')": inApp("location.replace('/a/replaced')"),
  "location.reload()": inApp("location.reload()"),
  "host: iframe.src = new URL": inHost("document.getElementById('app').src = arguments[0] + '/a/src2'", [A]),
  "host: iframe.src = same URL": inHost("document.getElementById('app').src = arguments[0] + '/a/'", [A]),
  "host: frames[0].location.replace(new URL)": inHost("frames[0].location.replace(arguments[0] + '/a/loc3')", [A]),
};
for (const [name, run] of Object.entries(kinds)) {
  test("q2 entries: " + name, async () => {
    await open();
    const before = await snap();
    const after = await step(run, 900);
    note("adds", after.len - before.len);
    note("new document", after.docs > before.docs);
    note("after", after);
    note("then top back()", await step(topBack(), 900));
  });
}

const starts = { direct: "/a/deep", "/__graft/init?to= (location.replace)": "/__graft/init?to=" + encodeURIComponent("/a/deep"), "cold reload (location.reload)": "/c/deep" };
for (const [name, src] of Object.entries(starts)) {
  test("q2 cold start: " + name, async () => {
    const tag = Date.now().toString(36);
    await wd("POST", S("/url"), { url: H + "/start" });
    await wd("POST", S("/url"), { url: H + "/h/" });
    await settle(1200);
    const L0 = await hlen();
    await exec("window.mount(arguments[0])", [src.replace("deep", "deep" + tag)]);
    await waitLoads(src.startsWith("/c/") ? 2 : 1);
    await settle(600);
    const s = await snap();
    note("adds (frame inserted after load)", s.len - L0);
    note("state", s);
    await wd("POST", S("/url"), { url: H + "/start" });
    await wd("POST", S("/url"), { url: H + "/h/?app=" + encodeURIComponent(src.replace("deep", "deep2" + tag)) });
    await waitLoads(src.startsWith("/c/") ? 2 : 1);
    await settle(600);
    note("adds (frame in the host's markup at load)", (await hlen()) - L0 - 2);
    note("then top back()", await step(topBack(), 900));
  });
}

test("q3 history.back()/go(-n) in the frame with no frame entries", async () => {
  await open();
  note("frame history.back()", await step(inApp("history.back()"), 1200));
});
test("q3 history.go(-2) in the frame with one frame entry", async () => {
  await open();
  await step(inApp("history.pushState(null, '', '/a/p1')"));
  note("frame history.go(-2)", await step(inApp("history.go(-2)"), 1200));
});
test("q3 frame history.back() over a host pushState entry", async () => {
  await open();
  await step(inHost("history.pushState({ host: 1 }, '', '/h/x' + location.search)"));
  note("frame history.back()", await step(inApp("history.back()"), 1200));
  note("frame history.forward()", await step(inApp("history.forward()"), 1200));
});

test("q4 removing the frame with unconsumed frame entries", async () => {
  await open();
  await step(inApp("history.pushState({ n: 1 }, '', '/a/p1')"));
  const s = await step(inApp("history.pushState({ n: 2 }, '', '/a/p2')"));
  const r = await step(inHost("window.unmount()"));
  note("length before/after removal", [s.len, r.len]);
  const backs = [];
  for (let i = 0; i < 3; i++) backs.push(await step(topBack(), 700));
  note("top back() x3 after removal", backs);
});
test("q4 removing the frame with unconsumed frame entries, browser Back", async () => {
  await open();
  await step(inApp("history.pushState({ n: 1 }, '', '/a/p1')"));
  await step(inApp("history.pushState({ n: 2 }, '', '/a/p2')"));
  await step(inHost("window.unmount()"));
  const backs = [];
  for (let i = 0; i < 3; i++) backs.push(await step(browserBack, 900));
  note("browser Back x3 after removal", backs);
});

const hostOwned = () => exec("window.onHostPop = (e) => window.post({ type: 'route', route: (e.state && e.state.route) || '/a/', state: (e.state && e.state.appState) || null })");
const go = (i) => async () => {
  await exec("history.pushState({ route: '/a/p' + arguments[0], appState: { i: arguments[0] } }, '', '/h/p' + arguments[0] + location.search)", [i]);
  await inFrame(() => exec("history.replaceState({ i: arguments[0] }, '', '/a/p' + arguments[0])", [i]));
};
const latency = async () => {
  const l = await hostLog();
  const o = [];
  l.forEach((e, i) => { if (e.t !== "host-popstate") return; const r = l.slice(i).find((x) => x.from === "app" && x.t === "routed"); if (r) o.push(Math.round((r.ts - e.ts) * 10) / 10); });
  return o;
};
test("q5 host pushState + frame replaceState, host-driven popstate", async () => {
  await open();
  await hostOwned();
  const L0 = await hlen();
  for (let i = 1; i <= 3; i++) await step(go(i));
  note("adds for 3 routes", (await hlen()) - L0);
  note("back", await step(topBack()));
  note("back", await step(topBack()));
  note("forward", await step(() => exec("history.forward()")));
  note("go(-2) in one traversal", await step(topBack(2)));
  note("go(+2)", await step(() => exec("history.go(2)")));
  note("host popstate -> app routed latency ms", await latency());
  note("3 x back() in one task (from /h/p2)", await step(() => exec("history.back(); history.back(); history.back();"), 1200));
});
test("q5 host-owned history with page.goBack()/goForward()", async () => {
  await open();
  await hostOwned();
  for (let i = 1; i <= 2; i++) await step(go(i));
  note("goBack, goBack, goForward", [await step(browserBack, 800), await step(browserBack, 800), await step(browserForward, 800)]);
});

// Safari's Back skips entries that script added without a user gesture: which of these count as with one?
const hostClick = async () => { const el = await wd("POST", S("/element"), { using: "css selector", value: "#hpush" }); await wd("POST", S("/element/" + el[ELEMENT] + "/click"), {}); };
const gesture = {
  "script pushState in the host (no gesture)": inHost("history.pushState({ host: 'script' }, '', '/h/script' + location.search)"),
  "click in the host, host pushState": hostClick,
  "script pushState in the frame (no gesture)": inApp("history.pushState({ g: 0 }, '', '/a/script')"),
  "click in the frame, frame pushState": click("#push"),
  "click in the frame, host pushState at once": click("#ask"),
  "click in the frame, host pushState after 1 s": async () => { await exec("window.askDelay = 1000"); await click("#ask")(); await sleep(1200); },
  "click in the frame, host pushState after 6 s": async () => { await exec("window.askDelay = 6000"); await click("#ask")(); await sleep(6200); },
};
for (const [name, run] of Object.entries(gesture)) {
  test("q8 browser Back after: " + name, async () => {
    await open();
    note("after", await step(run, 700));
    note("browser Back", await step(browserBack, 900));
    note("browser Back", await step(browserBack, 900));
  });
}

test("q6 Navigation API in the frame: availability and entries()", async () => {
  await open();
  note("host has navigation", await exec("return 'navigation' in window"));
  note("frame has navigation", await inFrame(() => exec("return 'navigation' in window")));
  await step(inHost("history.pushState(null, '', '/h/x' + location.search)"));
  await step(inApp("history.pushState(null, '', '/a/p1')"));
  const q = "const n = window.navigation; return n ? { entries: n.entries().map((e) => new URL(e.url).pathname), index: n.currentEntry.index, canGoBack: n.canGoBack } : null";
  note("frame entries()/currentEntry.index", await inFrame(() => exec(q)));
  note("host entries()/currentEntry.index", await exec(q));
});
const navKinds = {
  "history.pushState": inApp("history.pushState(null, '', '/a/pushed')"),
  "click <a href=#x>": kinds["click <a href=#x>"],
  "click <a href=/a/linked>": kinds["click <a href=/a/linked>"],
  "form GET submit": kinds["form GET submit"],
  "location.assign('/a/assigned')": kinds["location.assign('/a/assigned')"],
};
for (const mode of ["prevent", "redirect", "intercept"]) {
  for (const [name, run] of Object.entries(navKinds)) {
    test("q6 navigate " + mode + ": " + name, async () => {
      await open();
      if (!(await inFrame(() => exec("return 'navigation' in window")))) { note("skipped", "no Navigation API"); return; }
      await inFrame(() => exec("sessionStorage.setItem('mode', arguments[0])", [mode]));
      const before = await snap();
      const after = await step(run, 900);
      note("adds", after.len - before.len);
      note("new document", after.docs > before.docs);
      note("after", after);
    });
  }
}

test("q7 top reload with a frame pushState entry", async () => {
  await open();
  await step(inApp("history.pushState({ n: 1 }, '', '/a/p1')"));
  note("after reload (host markup src = /a/)", await step(() => wd("POST", S("/refresh"), {}), 1200));
  note("then back()", await step(topBack(), 900));
  note("then back()", await step(topBack(), 900));
});
test("q7 top reload with host-owned history (host URL encodes the route)", async () => {
  await open();
  await exec("history.pushState({ route: '/a/p1' }, '', '/h/p1?app=' + encodeURIComponent('/a/p1'))");
  await inFrame(() => exec("history.replaceState(null, '', '/a/p1')"));
  await exec("history.pushState({ route: '/a/p2' }, '', '/h/p2?app=' + encodeURIComponent('/a/p2-from-host-url'))");
  await inFrame(() => exec("history.replaceState(null, '', '/a/p2-from-frame')"));
  note("after reload: frame shows the src the host set, or the frame's last URL?", await step(() => wd("POST", S("/refresh"), {}), 1200));
  await hostOwned();
  note("then back()", await step(topBack(), 900));
});
test("q7 bfcache: leave the host and come back", async () => {
  await open();
  await step(inApp("history.pushState({ n: 1 }, '', '/a/p1')"));
  await wd("POST", S("/url"), { url: H + "/elsewhere" });
  note("after goBack to the host", await step(browserBack, 1500));
  note("host loads (2 = not from bfcache)", await exec("return window.hostLoads").catch(() => null));
  note("then back()", await step(topBack(), 900));
});
test("q7 bfcache with host-owned history: leave and come back", async () => {
  await open();
  await hostOwned();
  await step(go(1));
  await wd("POST", S("/url"), { url: H + "/elsewhere" });
  note("after goBack to the host", await step(browserBack, 1500));
  note("host loads (2 = not from bfcache)", await exec("return window.hostLoads").catch(() => null));
  await hostOwned();
  note("then back()", await step(topBack(), 900));
});
test("q7 deep link in a fresh tab", async () => {
  await wd("POST", S("/url"), { url: H + "/h/deep?app=" + encodeURIComponent("/__graft/init?to=/a/deep") });
  await waitLoads(1);
  note("state", await snap());
});

// ---------------------------------------------------------------- run

const srv = spawn(process.execPath, [here("./server.mjs")], { env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "ignore", "inherit"] });
children.push(srv);
await waitFor(H + "/start", 10000);
base = opt("driver", null);
if (!base) {
  const dport = 4444 + Math.floor(Math.random() * 500);
  const cmd = opt("driver-cmd", "/usr/bin/safaridriver");
  const c = spawn(cmd, cmd.endsWith("safaridriver") ? ["-p", String(dport)] : ["--port=" + dport], { stdio: ["ignore", "ignore", "inherit"] });
  children.push(c);
  base = "http://localhost:" + dport;
  await waitFor(base + "/status", 10000);
}
base = base.replace(/\/$/, "");
const caps = JSON.parse(opt("capabilities", '{"browserName":"safari"}'));
mkdirSync(here("./results/"), { recursive: true });
rmSync(out, { force: true });
let failed = 0;
for (const [name, fn] of tests) {
  if ((only && !name.includes(only)) || (skip && name.includes(skip))) continue;
  // A session per experiment: a new tab with a history of its own, as Playwright's page is.
  session = (await wd("POST", "/session", { capabilities: { alwaysMatch: caps } })).sessionId;
  obs = {};
  repeated = new Set();
  let status = "passed", error;
  try {
    await Promise.race([fn(), sleep(90000).then(() => { throw new Error("the experiment took over 90 s"); })]);
  } catch (e) { status = "failed"; error = String(e.message ?? e).split("\n")[0]; failed++; }
  await wd("DELETE", S("")).catch(() => undefined);
  appendFileSync(out, JSON.stringify({ test: name, status, error, obs }) + "\n");
  console.log((status === "passed" ? "ok   " : "FAIL ") + name + (error ? " — " + error : ""));
}
console.log("results: " + out);
process.exit(failed ? 1 : 0);
