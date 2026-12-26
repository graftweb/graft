// Runs the route-binding scenarios for every app in every engine; prints a matrix and writes results.json.
import { chromium, firefox, webkit } from "@playwright/test";
import fs from "node:fs";
const apps = JSON.parse(fs.readFileSync(new URL("./apps.json", import.meta.url)));
const only = process.env.APPS ? process.env.APPS.split(",") : Object.keys(apps).filter((a) => fs.existsSync(new URL("./" + apps[a].dir, import.meta.url)));
const engines = { chromium, firefox, webkit };
const useEngines = process.env.ENGINES ? process.env.ENGINES.split(",") : Object.keys(engines);
const HOST = "http://localhost:5100";
const results = {};
// BASE=1: the same scenario on the app origin itself, no host and no iframe (how each router behaves natively).
const BASE = !!process.env.BASE;
const appFrame = (page) => (BASE ? page.mainFrame() : page.frames()[1]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function scenario(page, name, a, rec) {
  const P = (r) => (a.hash ? "/#" + r : r);
  const deep = a.mpa ? "/b?tab=x" : "/items/2?tab=x";
  const deepWhere = deep;
  const frame = () => (BASE ? page : page.frameLocator("iframe"));
  const where = async () => (await frame().locator("#where").textContent({ timeout: 300 }).catch(() => "?")).trim();
  const hostSub = () => { const u = new URL(page.url()); return (BASE ? u.pathname : u.pathname.slice(("/h/" + name).length)) + u.search + u.hash; };
  const len = () => page.evaluate(() => history.length);
  // The host URL follows the app's by one message: wait for it before the next traversal.
  const settle = async (w) => { await waitWhere(w); for (let i = 0; i < 25 && hostSub() !== P(w === deepWhere ? deep : w); i++) await sleep(50); };
  const waitWhere = async (w) => { for (let i = 0; i < 25; i++) { if ((await where()) === w) return w; await sleep(100); } return where(); };
  const check = async (step, want, extra = {}) => {
    const got = await waitWhere(want.where);
    await sleep(150);
    const hs = hostSub();
    const l = await len();
    const ok = got === want.where && (want.host === undefined || hs === want.host) && (want.len === undefined || l === want.len);
    rec.push({ step, ok, got, host: hs, len: l, want, ...extra });
    return ok;
  };
  const click = (sel) => frame().locator(sel).click({ timeout: 3000 });
  await page.goto((BASE ? "http://127.0.0.1:" + a.port : HOST + "/h/" + name) + P(deep));
  await check("deep link", { where: deepWhere, host: P(deep) });
  const L0 = await len();
  await click("#to-a"); await check("push /a", { where: "/a", host: P("/a"), len: L0 + 1 });
  await click("#to-b"); await check("push /b", { where: "/b", host: P("/b"), len: L0 + 2 });
  await page.goBack(); await check("browser back", { where: "/a", host: P("/a"), len: L0 + 2 });
  await page.goBack(); await check("browser back x2", { where: deepWhere, host: P(deep) });
  await page.goForward(); await check("browser forward", { where: "/a", host: P("/a") });
  await click("#back"); await check("in-app back", { where: deepWhere, host: P(deep) });
  await page.goForward(); await check("forward again", { where: "/a", host: P("/a") });
  await click("#replace-b"); await check("replace /b", { where: "/b", host: P("/b"), len: L0 + 2 });
  await page.reload(); await check("reload", { where: "/b", host: P("/b") });
  await page.goBack(); await check("back after reload", { where: deepWhere, host: P(deep) });
  await page.goForward(); await check("forward after reload", { where: "/b", host: P("/b") });
  if (a.guard) {
    await click("#to-guard"); await check("push /guard", { where: "/guard", host: P("/guard") });
    await page.goBack().catch(() => {}); await sleep(800);
    await check("blocked back", { where: "/guard", host: P("/guard") });
    const f = appFrame(page);
    await f.evaluate(() => (window.__allow = true));
    await page.goBack().catch(() => {}); await check("unblocked back", { where: "/b", host: P("/b") });
  }
  {
    // Rapid traversals: two host backs in one task, then an in-app history.go(-2).
    const start = await where();
    const startHost = hostSub();
    await click("#to-a"); await settle("/a");
    await click("#to-b"); await settle("/b");
    // (Two history.back() calls in one task are coalesced into one traversal by WebKit, natively too.)
    await page.goBack(); await page.goBack();
    await sleep(500);
    await check("rapid back x2", { where: start, host: startHost });
    await page.goForward(); await settle("/a"); await page.goForward(); await settle("/b");
    await appFrame(page).evaluate(() => history.go(-2));
    await check("in-app go(-2)", { where: start, host: startHost });
  }
  if (!a.mpa) {
    await click("#to-long"); await waitWhere("/long");
    const f = appFrame(page);
    await f.evaluate(() => window.scrollTo(0, 1500)); await sleep(200);
    await click("#long-to-a"); await waitWhere("/a");
    await sleep(300);
    await page.goBack(); await waitWhere("/long"); await sleep(600);
    const y = await f.evaluate(() => window.scrollY);
    rec.push({ step: "scroll restored", ok: y > 1000, got: y, info: true });
  }
  if (a.hash && name === "hash") {
    // A fresh push first, so that no forward entry is left and the length grows by one.
    await click("#to-b"); await settle("/b");
    const l1 = await len();
    await click("#assign-a"); await check("location.hash = (push)", { where: "/a", host: P("/a"), len: l1 + 1 });
    await page.goBack(); await check("back from location.hash", { where: "/b", host: P("/b") });
  }
  const log = await appFrame(page).evaluate(() => window.__rb && window.__rb.log.slice(-40)).catch(() => null);
  return log;
}

for (const en of useEngines) {
  const browser = await engines[en].launch();
  for (const name of only) {
    const page = await browser.newPage();
    // NONAV=1: as in a browser without the Navigation API (the shim's click fallback).
    if (process.env.ABLATE) await page.addInitScript((v) => { if (location.port === "5100") localStorage.setItem("rb-ablate", v); }, process.env.ABLATE);
    if (process.env.NONAV) await page.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined, configurable: true }));
    const errors = [];
    page.on("pageerror", (e) => errors.push("host: " + e.message));
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 200)); });
    const rec = [];
    let log = null;
    try { log = await scenario(page, name, apps[name], rec); } catch (e) { rec.push({ step: "crash", ok: false, got: String(e.message).split("\n")[0] }); }
    (results[name] ??= {})[en] = { rec, errors: errors.slice(0, 8), log };
    const bad = rec.filter((r) => !r.ok);
    console.log(en.padEnd(9), name.padEnd(14), bad.length ? "FAIL " + bad.map((r) => r.step + "[" + r.got + " " + (r.host ?? "") + " len=" + (r.len ?? "") + "]").join("; ") : "ok (" + rec.length + ")");
    await page.close();
  }
  await browser.close();
}
fs.writeFileSync(new URL("./results-" + (process.env.TAG || "run") + ".json", import.meta.url), JSON.stringify(results, null, 1));
