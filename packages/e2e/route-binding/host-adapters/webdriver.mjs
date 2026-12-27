#!/usr/bin/env node
// The host adapter scenario (scenario.mjs) through a W3C WebDriver, no dependencies: real Safari via safaridriver,
// Safari in an iOS Simulator, or real Chrome via chromedriver. Writes results/<label>.<target>.json in the format of
// bound.spec.mjs.
//
//   node webdriver.mjs                                    # macOS Safari, every target
//   node webdriver.mjs --targets plain-history,next       # some targets
//   node webdriver.mjs --label ios-26 --capabilities '{"browserName":"safari","platformName":"iOS","safari:useSimulator":true,"safari:deviceUDID":"<udid>"}'
//   node webdriver.mjs --label chrome --driver-cmd /path/to/chromedriver --capabilities '{"browserName":"chrome"}'
//   node webdriver.mjs --ui-back                          # WebDriver Back/Forward (the browser's own button)
//
// Starts graft.mjs and the pages' servers unless --no-server. Build first: npm run build at the repository root, then
// node build.mjs here.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { frameScript, scenario } from "./scenario.mjs";
import { RUNTIME_PORT, SERVERS, targets } from "./targets.mjs";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf("--" + name); return i < 0 ? def : argv[i + 1]; };
const flag = (name) => argv.includes("--" + name);
const only = opt("targets", "");
const chosen = targets.filter((t) => !only || only.split(",").includes(t.name));
const label = opt("label", "safari");
const uiBack = flag("ui-back");
const caps = JSON.parse(opt("capabilities", '{"browserName":"safari"}'));
const driverCmd = opt("driver-cmd", "/usr/bin/safaridriver");
let driverUrl = opt("driver", "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
process.on("exit", () => children.forEach((c) => c.kill()));
process.on("SIGINT", () => process.exit(130));

async function waitFor(url, ms) {
  const end = Date.now() + ms;
  for (;;) {
    try { await fetch(url); return; } catch { if (Date.now() > end) throw new Error("nothing answers at " + url); await sleep(300); }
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
/** Runs fn in the frame of a bound app (found by script: it may be in a shadow root); null when there is none. */
async function inFrame(appId, fn) {
  await top();
  const f = await exec("return " + frameScript(appId));
  if (!f) return null;
  await wd("POST", "/frame", { id: f });
  try { return await fn(); } finally { await top(); }
}
// safaridriver answers "no such window" to a click whose page pushes a top-level history entry at once (the host
// does, on the app's message); the click did happen.
const clickEl = async (css) => {
  const e = await wd("POST", "/element", { using: "css selector", value: css });
  await wd("POST", "/element/" + e[ELEM] + "/click", {}).catch(async (err) => {
    if (!/no such window/.test(err.message)) throw err;
    await sleep(300);
  });
};

const driver = {
  goto: (url) => wd("POST", "/url", { url }),
  // The host origin's sessionStorage, set from one of its pages before the target page loads.
  setSession: async (origin, values) => {
    await wd("POST", "/url", { url: origin + "/other" });
    await exec("const v = " + JSON.stringify(values) + "; for (const k in v) sessionStorage.setItem(k, v[k]);");
  },
  top: async (js) => { await top(); return exec("return " + js); },
  route: (appId) => inFrame(appId, () => exec("return document.getElementById('where')?.textContent ?? null")).catch(() => null),
  click: (appId, css) => inFrame(appId, () => clickEl(css)),
  hostClick: async (css) => { await top(); await clickEl(css); },
  // By default the host page's history.back()/forward(): safaridriver's Back waits for a page load, and a traversal
  // that loads nothing can leave the session stuck. --ui-back uses WebDriver Back/Forward (the browser's own button,
  // which skips entries added without user interaction).
  back: async () => { await top(); if (uiBack) await wd("POST", "/back", {}); else await exec("history.back()"); },
  forward: async () => { await top(); if (uiBack) await wd("POST", "/forward", {}); else await exec("history.forward()"); },
  reload: async () => { await top(); await wd("POST", "/refresh", {}); },
  wait: sleep,
};

// ---------------------------------------------------------------- main
if (!flag("no-server")) {
  const names = new Set(chosen.map((t) => SERVERS.find((s) => t.origin.endsWith(":" + s.port))?.name));
  const run = (command) => {
    const c = spawn(command, { cwd: here("./"), shell: true, stdio: ["ignore", "ignore", "inherit"], detached: process.platform !== "win32" });
    children.push({ kill: () => { try { process.kill(-c.pid); } catch { c.kill(); } } });
  };
  run("node graft.mjs");
  for (const s of SERVERS.filter((s) => names.has(s.name))) run(s.command);
  await waitFor("http://localhost:" + RUNTIME_PORT + "/rb/pkg/products/", 20000);
  for (const s of SERVERS.filter((s) => names.has(s.name))) await waitFor("http://localhost:" + s.port + "/", 60000);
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
console.log(browser, "· back:", uiBack ? "WebDriver Back" : "history.back()");
fs.mkdirSync(here("./results/"), { recursive: true });
let failed = 0;
for (const t of chosen) {
  console.log("==", t.name);
  const log = (s) => console.log("   ", s.ok ? "ok  " : s.known ? "kn  " : "FAIL", s.label, s.ok ? "" : JSON.stringify({ got: s.got, len: s.len, want: s.want }));
  const out = await scenario(driver, t, label, log);
  for (const e of out.errors) console.log("    error", e);
  fs.writeFileSync(here("./results/" + label + "." + t.name + ".json"), JSON.stringify({ target: t.name, browser, label, back: uiBack ? "webdriver" : "script", ...out }, null, 2));
  if (out.errors.length || out.steps.some((s) => !s.ok && !s.known)) failed++;
}
await wd("DELETE", "");
sid = undefined;
console.log(failed, "target(s) with failures");
process.exit(failed ? 1 : 0);
