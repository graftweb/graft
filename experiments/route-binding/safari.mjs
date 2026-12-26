#!/usr/bin/env node
// The route-binding scenarios through a W3C WebDriver (no dependencies): real Safari via safaridriver, Safari in an
// iOS Simulator, or any other driver. A subset of run.mjs's scenario, step for step.
//
//   node safari.mjs                                   # macOS Safari, default app subset
//   node safari.mjs --apps rr7,vue --ablate nonav     # the shim's fallback path (no Navigation API)
//   node safari.mjs --label ios-26 --capabilities '{"browserName":"safari","platformName":"iOS","safari:useSimulator":true,"safari:deviceUDID":"<udid>"}'
//   node safari.mjs --driver-cmd /path/to/chromedriver --capabilities '{"browserName":"chrome"}'
//   node safari.mjs --ui-back                         # WebDriver Back/Forward (Safari's own button) instead of history.back()
//
// Starts server.mjs itself unless --no-server. Writes results-<label>.json next to this file.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf("--" + name); return i < 0 ? def : argv[i + 1]; };
const flag = (name) => argv.includes("--" + name);
const apps = JSON.parse(fs.readFileSync(here("./apps.json"), "utf8"));
const only = opt("apps", "rr7,vue,sveltekit,solid,angular,next,hash,mpa").split(",");
const label = opt("label", "safari");
const uiBack = flag("ui-back");
const ablate = opt("ablate", "");
const caps = JSON.parse(opt("capabilities", '{"browserName":"safari"}'));
const driverCmd = opt("driver-cmd", "/usr/bin/safaridriver");
const driverPort = Number(opt("driver-port", "4444"));
let driverUrl = opt("driver", "");
const HOST = "http://localhost:5100";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
process.on("exit", () => children.forEach((c) => c.kill()));
process.on("SIGINT", () => process.exit(130));

async function waitFor(url, ms) {
  const end = Date.now() + ms;
  for (;;) {
    try { await fetch(url); return; } catch (e) { if (Date.now() > end) throw new Error("nothing answers at " + url); await sleep(200); }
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
const exec = (script, ...args) => wd("POST", "/execute/sync", { script, args });
const top = () => wd("POST", "/frame", { id: null });
async function inFrame(fn) {
  await top();
  const f = await wd("POST", "/element", { using: "css selector", value: "iframe" });
  await wd("POST", "/frame", { id: f });
  try { return await fn(); } finally { await top(); }
}
const find = async (css) => { const e = await wd("POST", "/element", { using: "css selector", value: css }); if (process.env.WD_DEBUG) console.log("find", css, JSON.stringify(e)); return e; };
const hostUrl = async () => { await top(); return wd("GET", "/url"); };

// ---------------------------------------------------------------- scenario (as run.mjs)
async function scenario(name, a, rec) {
  const P = (r) => (a.hash ? "/#" + r : r);
  const deep = a.mpa ? "/b?tab=x" : "/items/2?tab=x";
  const deepWhere = deep;
  const where = () => inFrame(async () => { try { return (await exec("var e=document.getElementById('where');return e?e.textContent.trim():'?'")) ; } catch { return "?"; } }).catch(() => "?");
  const hostSub = async () => { const u = new URL(await hostUrl()); return u.pathname.slice(("/h/" + name).length) + u.search + u.hash; };
  const len = async () => { await top(); return exec("return history.length"); };
  const waitWhere = async (w) => { for (let i = 0; i < 25; i++) { if ((await where()) === w) return w; await sleep(100); } return where(); };
  const settle = async (w) => { await waitWhere(w); for (let i = 0; i < 25 && (await hostSub()) !== P(w === deepWhere ? deep : w); i++) await sleep(50); };
  const check = async (step, want, extra = {}) => {
    const got = await waitWhere(want.where);
    await sleep(150);
    const hs = await hostSub();
    const l = await len();
    const ok = got === want.where && (want.host === undefined || hs === want.host) && (want.len === undefined || l === want.len);
    rec.push({ step, ok, got, host: hs, len: l, want, ...extra });
    console.log("   ", ok ? "ok  " : "FAIL", step, ok ? "" : JSON.stringify({ got, host: hs, len: l, want }));
    if (!ok && process.env.WD_DEBUG) { await top(); console.log("     host log", JSON.stringify(await exec("return window.__hostLog.slice(-12)"))); console.log("     app log", JSON.stringify(await frameExec("return window.__rb.log.slice(-12)"))); }
    return ok;
  };
  // safaridriver answers "no such window" to a click whose page pushes a top-level history entry at once (the host
  // does, on the app's message); the click did happen.
  const click = (css) => inFrame(async () => {
    const e = await find(css);
    await wd("POST", "/element/" + e[ELEM] + "/click", {}).catch(async (err) => {
      if (!/no such window/.test(err.message)) throw err;
      await sleep(300);
    });
  });
  const frameExec = (s) => inFrame(() => exec(s));
  // By default the host page's history.back()/forward(): safaridriver's Back waits for a page load, and a traversal
  // that loads nothing can leave the session stuck (Safari then has to be quit). --ui-back uses WebDriver Back/Forward,
  // which is Safari's own back button (it skips entries added without user interaction).
  const back = async () => { await top(); if (uiBack) await wd("POST", "/back", {}); else await exec("history.back()"); };
  const forward = async () => { await top(); if (uiBack) await wd("POST", "/forward", {}); else await exec("history.forward()"); };

  await wd("POST", "/url", { url: HOST + "/elsewhere" });
  await exec("localStorage.setItem('rb-ablate', arguments[0])", ablate);
  await wd("POST", "/url", { url: HOST + "/h/" + name + P(deep) });
  await check("deep link", { where: deepWhere, host: P(deep) });
  const L0 = await len();
  await click("#to-a"); await check("push /a", { where: "/a", host: P("/a"), len: L0 + 1 });
  await click("#to-b"); await check("push /b", { where: "/b", host: P("/b"), len: L0 + 2 });
  await back(); await check("browser back", { where: "/a", host: P("/a"), len: L0 + 2 });
  await back(); await check("browser back x2", { where: deepWhere, host: P(deep) });
  await forward(); await check("browser forward", { where: "/a", host: P("/a") });
  await click("#back"); await check("in-app back", { where: deepWhere, host: P(deep) });
  await forward(); await check("forward again", { where: "/a", host: P("/a") });
  await click("#replace-b"); await check("replace /b", { where: "/b", host: P("/b"), len: L0 + 2 });
  await top(); await wd("POST", "/refresh", {}); await check("reload", { where: "/b", host: P("/b") });
  await back(); await check("back after reload", { where: deepWhere, host: P(deep) });
  await forward(); await check("forward after reload", { where: "/b", host: P("/b") });
  if (a.guard) {
    await click("#to-guard"); await check("push /guard", { where: "/guard", host: P("/guard") });
    await back().catch(() => {}); await sleep(800);
    await check("blocked back", { where: "/guard", host: P("/guard") });
    await frameExec("window.__allow = true");
    await back().catch(() => {}); await check("unblocked back", { where: "/b", host: P("/b") });
  }
  {
    const start = await where();
    if (process.env.WD_DEBUG) console.log("     before rapid len", await len());
    const startHost = await hostSub();
    await click("#to-a"); await settle("/a");
    await click("#to-b"); await settle("/b");
    await back(); await back();
    await sleep(500);
    await check("rapid back x2", { where: start, host: startHost });
    await forward(); await settle("/a"); await forward(); await settle("/b");
    await frameExec("history.go(-2)");
    await check("in-app go(-2)", { where: start, host: startHost });
  }
  if (!a.mpa) {
    // Routers finish a navigation (scroll to top included) a little after rendering it.
    await click("#to-long"); await waitWhere("/long"); await sleep(500);
    // The link sits at the bottom of the long page; bring it into the frame's view first (safaridriver does not scroll
    // inside frames), which leaves the frame scrolled well past 1000.
    // safaridriver's click does not reach a link scrolled into view inside the frame, so this one is a script click
    // (it still counts as the input that starts the navigation for the shim; back is history.back(), which skips
    // nothing).
    const before = await frameExec("window.scrollTo(0, 1500); document.getElementById('long-to-a').scrollIntoView({ block: 'center' }); return [window.scrollY, document.documentElement.scrollHeight, innerHeight, location.pathname]");
    await sleep(200);
    const atClick = await frameExec("var y = window.scrollY; document.getElementById('long-to-a').click(); return y");
    if (process.env.WD_DEBUG) console.log("     scrollY at click", atClick);
    const left = (await waitWhere("/a")) === "/a";
    await sleep(300);
    await back(); await waitWhere("/long"); await sleep(600);
    if (process.env.WD_DEBUG) { await top(); console.log("     host entry", await exec("return JSON.stringify(history.state)")); console.log("     app log", JSON.stringify(await frameExec("return window.__rb.log.slice(-6)"))); }
    const y = await frameExec("return window.scrollY");
    const ok = left && (await where()) === "/long" && y > 1000;
    rec.push({ step: "scroll restored", ok, got: y, before, left, info: true });
    console.log("   ", ok ? "ok  " : "FAIL", "scroll restored", JSON.stringify({ y, before, left }));
  }
  if (a.hash && name === "hash") {
    // A fresh push first, so that no forward entry is left and the length grows by one.
    await click("#to-b"); await settle("/b");
    const l1 = await len();
    await click("#assign-a"); await check("location.hash = (push)", { where: "/a", host: P("/a"), len: l1 + 1 });
    await back(); await check("back from location.hash", { where: "/b", host: P("/b") });
  }
  return frameExec("return window.__rb ? window.__rb.log.slice(-40) : null").catch(() => null);
}

// ---------------------------------------------------------------- main
if (!flag("no-server")) {
  const c = spawn(process.execPath, [here("./server.mjs")], { stdio: ["ignore", "ignore", "inherit"] });
  children.push(c);
  await waitFor(HOST + "/elsewhere", 10000);
}
if (!driverUrl) {
  const c = spawn(driverCmd, ["--port=" + driverPort], { stdio: ["ignore", "ignore", "inherit"] });
  children.push(c);
  driverUrl = "http://localhost:" + driverPort;
  await waitFor(driverUrl + "/status", 15000);
}
const created = await fetch(driverUrl + "/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capabilities: { alwaysMatch: caps } }) }).then((r) => r.json());
if (!created.value?.sessionId) throw new Error("no session: " + JSON.stringify(created.value).slice(0, 300));
sid = created.value.sessionId;
const browser = created.value.capabilities?.browserName + " " + created.value.capabilities?.browserVersion;
console.log(browser, "· ablate:", ablate || "none", "· back:", uiBack ? "WebDriver Back" : "history.back()");
const results = { browser, ablate, back: uiBack ? "webdriver" : "script", apps: {} };
let failed = 0;
for (const name of only) {
  console.log("==", name);
  const rec = [];
  let log = null;
  try { log = await scenario(name, apps[name], rec); } catch (e) { rec.push({ step: "crash", ok: false, got: String(e.message).split("\n")[0] }); console.log("    crash", e.message); }
  results.apps[name] = { rec, log };
  if (rec.some((r) => !r.ok && !r.info)) failed++;
}
await wd("DELETE", "");
sid = undefined;
fs.writeFileSync(here("./results-" + label + ".json"), JSON.stringify(results, null, 1));
console.log("wrote results-" + label + ".json;", failed, "app(s) with failures");
process.exit(failed ? 1 : 0);
