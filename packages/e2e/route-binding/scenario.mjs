// The route binding scenario of one test app, step for step, independent of the browser driver (Playwright in
// apps.spec.ts, W3C WebDriver in webdriver.mjs) and of the harness (the lab's mock host and prototype shim, or the
// real host and runtime). Each step records { step, ok, got, host, len, want }; "info" steps are measurements that
// do not fail the run.
//
// A driver:  goto(url), url() (the top page's), top(body) and frame(body) (a function body run in the top page or in
//            the app frame; its return value comes back), click(css) and clickInView(css) (in the app frame; the
//            latter for an element the script just scrolled into view), back(), forward(), reload().
// A harness: hostUrl(name, route) (the host URL that binds app name at its route), hostRoute(name, url) (the app
//            route a host URL stands for, in the same form), loadMs (how long a page load may take to show the app).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The steps an app runs, from its apps.json entry (and the harness: only the graft host navigates itself). */
export function stepsOf(a, h = {}) {
  const s = ["deep link", "push /a", "push /b", "browser back", "browser back x2", "browser forward", "in-app back", "forward again", "replace /b", "reload", "back after reload", "forward after reload"];
  if (a.guard) s.push("push /guard", "blocked back", "unblocked back");
  s.push("rapid back x2", "in-app go(-2)");
  if (!a.mpa) s.push("scroll restored");
  if (a.assignHash) s.push("location.hash = (push)", "back from location.hash");
  if (a.form) s.push("GET form (push)", "back from the form");
  if (h.navigate) s.push("host navigation", "back from the host navigation");
  return s;
}

export async function scenario(d, h, name, a, rec, log = () => {}) {
  const P = (r) => (a.hash ? "/#" + r : r);
  const deep = a.mpa ? "/b?tab=x" : "/items/2?tab=x";
  const where = async () => {
    try {
      return String(await d.frame("var e = document.getElementById('where'); return e ? e.textContent.trim() : '?'")).trim();
    } catch {
      return "?";
    }
  };
  const hostSub = async () => h.hostRoute(name, await d.url());
  const len = () => d.top("return history.length");
  const waitWhere = async (w) => {
    for (let i = 0; i < 25; i++) {
      if ((await where()) === w) return w;
      await sleep(100);
    }
    return where();
  };
  // The host URL follows the app's by one message: wait for it before the next traversal.
  const settle = async (w) => {
    await waitWhere(w);
    for (let i = 0; i < 25 && (await hostSub()) !== P(w); i++) await sleep(50);
  };
  // A page load: the app shows up once the host has (re)installed and booted it.
  const loaded = async () => {
    for (let i = 0, n = (h.loadMs ?? 3000) / 100; i < n && (await where()) === "?"; i++) await sleep(100);
  };
  const check = async (step, want, extra = {}) => {
    const got = await waitWhere(want.where);
    await sleep(150);
    const host = await hostSub();
    const l = await len();
    const ok = got === want.where && (want.host === undefined || host === want.host) && (want.len === undefined || l === want.len);
    const r = { step, ok, got, host, len: l, want, ...extra };
    rec.push(r);
    log(r);
    return ok;
  };

  await d.goto(h.hostUrl(name, P(deep)));
  await loaded();
  await check("deep link", { where: deep, host: P(deep) });
  const L0 = await len();
  await d.click("#to-a"); await check("push /a", { where: "/a", host: P("/a"), len: L0 + 1 });
  await d.click("#to-b"); await check("push /b", { where: "/b", host: P("/b"), len: L0 + 2 });
  await d.back(); await check("browser back", { where: "/a", host: P("/a"), len: L0 + 2 });
  await d.back(); await check("browser back x2", { where: deep, host: P(deep) });
  await d.forward(); await check("browser forward", { where: "/a", host: P("/a") });
  await d.click("#back"); await check("in-app back", { where: deep, host: P(deep) });
  await d.forward(); await check("forward again", { where: "/a", host: P("/a") });
  await d.click("#replace-b"); await check("replace /b", { where: "/b", host: P("/b"), len: L0 + 2 });
  await d.reload(); await loaded(); await check("reload", { where: "/b", host: P("/b") });
  await d.back(); await check("back after reload", { where: deep, host: P(deep) });
  await d.forward(); await check("forward after reload", { where: "/b", host: P("/b") });
  if (a.guard) {
    await d.click("#to-guard"); await check("push /guard", { where: "/guard", host: P("/guard") });
    await d.back().catch(() => {}); await sleep(800);
    await check("blocked back", { where: "/guard", host: P("/guard") });
    await d.frame("window.__allow = true");
    await d.back().catch(() => {}); await check("unblocked back", { where: "/b", host: P("/b") });
  }
  {
    // Rapid traversals: two host backs in a row, then an in-app history.go(-2).
    const start = await where();
    const startHost = await hostSub();
    await d.click("#to-a"); await settle("/a");
    await d.click("#to-b"); await settle("/b");
    await d.back(); await d.back();
    await sleep(500);
    await check("rapid back x2", { where: start, host: startHost });
    await d.forward(); await settle("/a"); await d.forward(); await settle("/b");
    await d.frame("history.go(-2)");
    await check("in-app go(-2)", { where: start, host: startHost });
  }
  if (!a.mpa) {
    // Routers finish a navigation (scrolling to the top included) a little after rendering it.
    await d.click("#to-long"); await waitWhere("/long"); await sleep(500);
    // A trusted click first: WebDriver's clickInView below is a script click, and a push without user input since the
    // last one becomes a replace. Over a second before the push, so that the shim keeps the scroll position of the
    // push itself, not of this click.
    await d.click("#where"); await sleep(1100);
    // The link sits at the bottom of the long page: scroll past 1000 and bring it into view, then follow it.
    await d.frame("window.scrollTo(0, 1500); document.getElementById('long-to-a').scrollIntoView({ block: 'center' })");
    await sleep(200);
    await d.clickInView("#long-to-a");
    const left = (await waitWhere("/a")) === "/a";
    await sleep(300);
    await d.back(); await waitWhere("/long"); await sleep(600);
    const y = await d.frame("return window.scrollY");
    const r = { step: "scroll restored", ok: left && (await where()) === "/long" && y > 1000, got: y, left, info: true };
    rec.push(r);
    log(r);
  }
  if (a.assignHash) {
    // A fresh push first, so that no forward entry is left and the length grows by one.
    await d.click("#to-b"); await settle("/b");
    const l1 = await len();
    await d.click("#assign-a"); await check("location.hash = (push)", { where: "/a", host: P("/a"), len: l1 + 1 });
    await d.back(); await check("back from location.hash", { where: "/b", host: P("/b") });
  }
  if (a.form) {
    // A GET form no router handles: a document navigation that must make one host entry, not an entry of the frame.
    await d.click("#to-a"); await settle("/a");
    const l1 = await len();
    await d.click("#form-submit"); await check("GET form (push)", { where: "/b?q=1", host: P("/b?q=1"), len: l1 + 1 });
    await d.back(); await check("back from the form", { where: "/a", host: P("/a") });
  }
  if (h.navigate) {
    // The host navigates by itself (instance.navigate, as a host link would): a new host entry without app state,
    // which the app follows; then back into an entry the app's router made.
    const before = await where();
    const beforeHost = await hostSub();
    const target = before === "/a" ? "/b" : "/a";
    // (A forward entry may be left from the scroll step: the new entry replaces it, so the length is not checked.)
    await h.navigate(d, P(target)); await check("host navigation", { where: target, host: P(target) });
    await d.back(); await check("back from the host navigation", { where: before, host: beforeHost });
  }
}

const underH = (origin) => ({
  origin,
  hostUrl: (name, route) => origin + "/h/" + name + route,
  // The app's root is the base itself (/h/<app>, trailingSlash "never") or the base and a slash (the lab's host).
  hostRoute: (name, url) => {
    const u = new URL(url);
    return (u.pathname.slice(("/h/" + name).length) || "/") + u.search + u.hash;
  },
});
/** The steps of scenarioLite. */
export function liteStepsOf(a) {
  const s = ["deep link", "host push /a", "host push /b", "browser back", "browser back x2", "browser forward", "in-app back", "forward again", "replace /b", "reload", "back after reload", "forward after reload", "app link (unattended: replace)"];
  if (a.assignHash) s.push("location.hash = (follows)");
  if (a.form) s.push("GET form (follows)");
  return s;
}

/**
 * The scenario for a browser where no click reaches the page (Safari in the iOS Simulator without Simulator.app):
 * every click is a script click, so no app push may make an entry (docs/design/07 §9.5). The host makes the entries
 * (instance.navigate, h.navigate), the browser traverses them, and the app's own navigations are checked to keep the
 * host URL in step without adding entries. Graft harness only.
 */
export async function scenarioLite(d, h, name, a, rec, log = () => {}) {
  const P = (r) => (a.hash ? "/#" + r : r);
  const deep = a.mpa ? "/b?tab=x" : "/items/2?tab=x";
  const where = async () => {
    try {
      return String(await d.frame("var e = document.getElementById('where'); return e ? e.textContent.trim() : '?'")).trim();
    } catch {
      return "?";
    }
  };
  const hostSub = async () => h.hostRoute(name, await d.url());
  const len = () => d.top("return history.length");
  const waitWhere = async (w) => {
    for (let i = 0; i < 25; i++) {
      if ((await where()) === w) return w;
      await sleep(100);
    }
    return where();
  };
  const loaded = async () => {
    for (let i = 0, n = (h.loadMs ?? 3000) / 100; i < n && (await where()) === "?"; i++) await sleep(100);
  };
  const check = async (step, want) => {
    const got = await waitWhere(want.where);
    await sleep(150);
    const host = await hostSub();
    const l = await len();
    const ok = got === want.where && (want.host === undefined || host === want.host) && (want.len === undefined || l === want.len);
    const r = { step, ok, got, host, len: l, want };
    rec.push(r);
    log(r);
    return ok;
  };
  const click = (css) => d.frame("document.querySelector(" + JSON.stringify(css) + ").click()");

  await d.goto(h.hostUrl(name, P(deep)));
  await loaded();
  await check("deep link", { where: deep, host: P(deep) });
  const L0 = await len();
  await h.navigate(d, P("/a")); await check("host push /a", { where: "/a", host: P("/a"), len: L0 + 1 });
  await h.navigate(d, P("/b")); await check("host push /b", { where: "/b", host: P("/b"), len: L0 + 2 });
  await d.back(); await check("browser back", { where: "/a", host: P("/a"), len: L0 + 2 });
  await d.back(); await check("browser back x2", { where: deep, host: P(deep) });
  await d.forward(); await check("browser forward", { where: "/a", host: P("/a") });
  await click("#back"); await check("in-app back", { where: deep, host: P(deep) });
  await d.forward(); await check("forward again", { where: "/a", host: P("/a") });
  await click("#replace-b"); await check("replace /b", { where: "/b", host: P("/b"), len: L0 + 2 });
  await d.reload(); await loaded(); await check("reload", { where: "/b", host: P("/b") });
  await d.back(); await check("back after reload", { where: deep, host: P(deep) });
  await d.forward(); await check("forward after reload", { where: "/b", host: P("/b") });
  await click("#to-a"); await check("app link (unattended: replace)", { where: "/a", host: P("/a"), len: L0 + 2 });
  if (a.assignHash) {
    // Without the Navigation API this is a real entry of the frame; the host URL follows it (§13).
    await click("#to-b"); await waitWhere("/b");
    await click("#assign-a"); await check("location.hash = (follows)", { where: "/a", host: P("/a") });
  }
  if (a.form) {
    await click("#form-submit"); await check("GET form (follows)", { where: "/b?q=1", host: P("/b?q=1") });
  }
}

/** The lab harness: lab/server.mjs's mock host and the prototype shim. */
export const labHarness = (origin = "http://localhost:5100") => ({ name: "lab", ...underH(origin), loadMs: 3000 });
/** The graft harness: graft/server.mjs, the real host SDK and runtime; the app is installed on every page load. */
export const graftHarness = (origin = "http://localhost:5300") => ({
  name: "graft",
  ...underH(origin),
  loadMs: 20000,
  /** A navigation of the host itself to an app route (instance.navigate: the host URL first, a new entry). */
  navigate: (d, route) => d.top("rbHost.inst.navigate(" + JSON.stringify(route) + "); return 1"),
});
export const harnessOf = (kind, origin) => (kind === "graft" ? graftHarness(origin) : labHarness(origin));
export const defaultPort = (kind) => (kind === "graft" ? 5300 : 5100);
