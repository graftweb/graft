#!/usr/bin/env node
// The route binding scenario (scenario.mjs) through a W3C WebDriver, no dependencies: real Safari via safaridriver,
// Safari in an iOS Simulator, or another driver (chromedriver for real Chrome). Writes results/<label>.jsonl in the
// format of apps.spec.ts.
//
//   node webdriver.mjs                                   # macOS Safari, the default app subset
//   node webdriver.mjs --apps rr7,vue --ablate nonav     # the shim's path without the Navigation API (lab)
//   node webdriver.mjs --label ios-26 --capabilities '{"browserName":"safari","platformName":"iOS","safari:useSimulator":true,"safari:deviceUDID":"<udid>"}'
//   node webdriver.mjs --label chrome --driver-cmd /path/to/chromedriver --capabilities '{"browserName":"chrome"}'
//   node webdriver.mjs --ui-back                         # WebDriver Back/Forward (the browser's own button) instead of history.back()
//   node webdriver.mjs --harness graft [--options '{"sdk":true}']    # the real host and runtime (npm run build first)
//   node webdriver.mjs --harness graft --script-clicks --label ios-26-lite --capabilities '{...iOS...}'
//                                                        # where no click reaches the page: scenarioLite (scenario.mjs)
//
// Starts the harness's server itself unless --no-server (then --origin <host origin>). Build the test apps first:
// node build.mjs.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { defaultPort, harnessOf, liteStepsOf, scenario, scenarioLite, stepsOf } from "./scenario.mjs";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf("--" + name); return i < 0 ? def : argv[i + 1]; };
const flag = (name) => argv.includes("--" + name);
const apps = JSON.parse(fs.readFileSync(here("./apps.json"), "utf8"));
const only = opt("apps", "rr7,vue,sveltekit,solid,angular,next,hash,mpa").split(",");
for (const n of only) if (!apps[n]) throw new Error("unknown app " + n);
const label = opt("label", "safari");
const uiBack = flag("ui-back");
const lite = flag("script-clicks");
const ablate = opt("ablate", "");
const caps = JSON.parse(opt("capabilities", '{"browserName":"safari"}'));
const driverCmd = opt("driver-cmd", "/usr/bin/safaridriver");
const kind = opt("harness", "lab") === "graft" ? "graft" : "lab";
const options = opt("options", "");
const port = Number(opt("port", String(defaultPort(kind))));
const harness = harnessOf(kind, opt("origin", "http://localhost:" + port));
if (lite && kind !== "graft") throw new Error("--script-clicks needs --harness graft (the host makes the entries)");
let driverUrl = opt("driver", "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
process.on("exit", () => children.forEach((c) => c.kill()));
process.on("SIGINT", () => process.exit(130));

async function waitFor(url, ms) {
  const end = Date.now() + ms;
  for (;;) {
    try { await fetch(url); return; } catch { if (Date.now() > end) throw new Error("nothing answers at " + url); await sleep(200); }
  }
}

// ---------------------------------------------------------------- WebDriver
let sid;
async function wd(method, path, body) {
  const r = await fetch(driverUrl + "/session" + (sid ? "/" + sid : "") + path, {
    method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(method + " " + path + ": " + (j.value?.error || r.status) + " " + (j.value?.message || "").split("\n")[0]);
  return j.value;
}
const ELEM = "element-6066-11e4-a52e-4f735466cecf";
const exec = (script) => wd("POST", "/execute/sync", { script, args: [] });
const top = () => wd("POST", "/frame", { id: null });
async function inFrame(fn) {
  await top();
  const f = await wd("POST", "/element", { using: "css selector", value: "iframe" });
  await wd("POST", "/frame", { id: f });
  try { return await fn(); } finally { await top(); }
}

const driver = {
  goto: (url) => wd("POST", "/url", { url }),
  url: async () => { await top(); return wd("GET", "/url"); },
  top: async (body) => { await top(); return exec(body); },
  frame: (body) => inFrame(() => exec(body)),
  // safaridriver answers "no such window" to a click whose page pushes a top-level history entry at once (the host
  // does, on the app's message); the click did happen.
  click: (css) => inFrame(async () => {
    const e = await wd("POST", "/element", { using: "css selector", value: css });
    await wd("POST", "/element/" + e[ELEM] + "/click", {}).catch(async (err) => {
      if (!/no such window/.test(err.message)) throw err;
      await sleep(300);
    });
  }),
  // safaridriver's click does not reach an element scrolled into view inside a frame: a script click (it still counts
  // as the input that starts the navigation for the shim).
  clickInView: (css) => inFrame(() => exec("document.querySelector(" + JSON.stringify(css) + ").click()")),
  // By default the host page's history.back()/forward(): safaridriver's Back waits for a page load, and a traversal
  // that loads nothing can leave the session stuck (Safari then has to be quit). --ui-back uses WebDriver Back/Forward,
  // which is Safari's own back button (it skips entries added without user interaction).
  back: async () => { await top(); if (uiBack) await wd("POST", "/back", {}); else await exec("history.back()"); },
  forward: async () => { await top(); if (uiBack) await wd("POST", "/forward", {}); else await exec("history.forward()"); },
  reload: async () => { await top(); await wd("POST", "/refresh", {}); },
};

// ---------------------------------------------------------------- main
if (!flag("no-server")) {
  const c = spawn(process.execPath, [here("./" + kind + "/server.mjs")], { env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "ignore", "inherit"] });
  children.push(c);
  await waitFor(harness.origin + "/", 10000);
}
if (!driverUrl) {
  const p = 4444 + Math.floor(Math.random() * 500);
  const c = spawn(driverCmd, ["--port=" + p], { stdio: ["ignore", "ignore", "inherit"] });
  children.push(c);
  driverUrl = "http://localhost:" + p;
  await waitFor(driverUrl + "/status", 15000);
}
const created = await fetch(driverUrl + "/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capabilities: { alwaysMatch: caps } }) }).then((r) => r.json());
if (!created.value?.sessionId) throw new Error("no session: " + JSON.stringify(created.value).slice(0, 300));
sid = created.value.sessionId;
const browser = created.value.capabilities?.browserName + " " + created.value.capabilities?.browserVersion;
console.log(browser, "· harness:", kind, "· ablate:", ablate || "none", "· back:", uiBack ? "WebDriver Back" : "history.back()");
fs.mkdirSync(here("./results/"), { recursive: true });
const out = here("./results/" + label + ".jsonl");
fs.rmSync(out, { force: true });
let failed = 0;
for (const name of only) {
  console.log("==", name);
  const rec = [];
  // The lab host reads its ablations, the graft host its options, from the host origin's localStorage.
  await driver.goto(harness.origin + "/elsewhere");
  await exec("localStorage.setItem('rb-ablate', " + JSON.stringify(ablate) + "); localStorage.setItem('rb-options', " + JSON.stringify(options || "{}") + ")");
  const log = (r) => console.log("   ", r.ok ? "ok  " : r.info ? "info" : "FAIL", r.step, r.ok ? "" : JSON.stringify({ got: r.got, host: r.host, len: r.len, want: r.want }));
  try { await (lite ? scenarioLite : scenario)(driver, harness, name, apps[name], rec, log); } catch (e) { rec.push({ step: "crash", ok: false, got: String(e.message).split("\n")[0] }); console.log("    crash", e.message); }
  // The binding's own account of a failed run (graft harness).
  const bad = rec.some((r) => !r.ok && !r.info);
  const diag = bad && kind === "graft" ? await driver.top("return globalThis.rbHost ? rbHost.diagnostics().bindings.map(function (b) { return Object.assign({}, b, { messages: b.messages.slice(-60) }); }) : null").catch(() => null) : null;
  fs.appendFileSync(out, JSON.stringify({ app: name, browser, label, harness: kind, lite, back: uiBack ? "webdriver" : "script", rec, ...(diag ? { diag } : {}) }) + "\n");
  if (rec.some((r) => !r.ok && !r.info) || rec.length !== (lite ? liteStepsOf(apps[name]) : stepsOf(apps[name], harness)).length) failed++;
}
await wd("DELETE", "");
sid = undefined;
console.log("wrote results/" + label + ".jsonl;", failed, "app(s) with failures");
process.exit(failed ? 1 : 0);
