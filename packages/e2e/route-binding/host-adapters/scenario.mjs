// The host adapter scenario, step for step, for any driver: Playwright (bound.spec.mjs) or a W3C WebDriver
// (webdriver.mjs: real Safari, Safari in an iOS Simulator, real Chrome). Each host page binds the test app
// "products" to /products (hostParams lang) and "panel" to ?panel=, through its router's adapter. After every step it
// records the host URL, the route each app shows, the host's history length, and the page's frames.
//
// A driver: goto(url), setSession(origin, values), top(js) (an expression evaluated in the host page),
// route(appId) (the app's #where, or null), click(appId, css) (in the app's frame), hostClick(css), back(), forward(),
// reload(), wait(ms).

export const PRODUCTS = "com.e2e.ha.products";
export const PANEL = "com.e2e.ha.panel";

/** The iframe of a bound app: in a container marked with its id, or in the shadow root of <graft-app app-id>. */
export const frameScript = (appId) =>
  `(document.querySelector('[data-graft-app="${appId}"] iframe') ?? document.querySelector('graft-app[app-id="${appId}"]')?.shadowRoot?.querySelector('iframe') ?? null)`;

/** Host URLs compared as the binding compares them: the query parameters decoded (vue-router writes ?panel=/a?x=1). */
export const sameUrl = (a, b) => {
  const x = new URL(a, "http://h.invalid");
  const y = new URL(b, "http://h.invalid");
  return x.pathname === y.pathname && x.hash === y.hash && JSON.stringify([...x.searchParams]) === JSON.stringify([...y.searchParams]);
};

/** Runs the scenario on one target; returns { steps, errors }. log(step) is called after each step. */
export async function scenario(d, t, browser, log = () => {}) {
  const p = t.prefix ?? "";
  const out = { steps: [], errors: [] };
  const check = async (label, want) => {
    const url = p + want.url;
    const ok = (g) => sameUrl(g.url, url) && (want.products === undefined || g.products === want.products) && (want.panel === undefined || g.panel === want.panel);
    const deadline = Date.now() + 6000;
    let got;
    for (;;) {
      got = { url: await d.top("location.pathname + location.search + location.hash"), products: (await d.route(PRODUCTS)) ?? "(none)", panel: (await d.route(PANEL)) ?? "(none)" };
      if (ok(got) || Date.now() > deadline) break;
      await d.wait(150);
    }
    await d.wait(150);
    const s = await d.top(STATE_EXPR);
    const step = { label, want: { ...want, url }, got, ...s, rsc: d.rsc ? d.rsc() : [] };
    step.ok = ok(got) && (want.len === undefined || s.len === want.len);
    step.known = !step.ok && !!t.known?.[browser]?.includes(label);
    out.steps.push(step);
    log(step);
    return step;
  };
  try {
    if (t.session) await d.setSession(t.origin, t.session);
    await d.goto(t.origin + p + "/products/a?x=1");
    // A deep link: the app starts at the route the host URL gives.
    const s0 = await check("deep link", { url: "/products/a?x=1", products: "/a?x=1", panel: "/" });
    const len0 = s0.len;
    const frames = s0.frames.join();
    await d.click(PRODUCTS, "#to-b");
    await check("app push", { url: "/products/b#h", products: "/b#h", len: len0 + 1 });
    await d.click(PRODUCTS, "#to-c");
    await check("app push", { url: "/products/c/d", products: "/c/d", len: len0 + 2 });
    await d.click(PANEL, "#to-a");
    await check("panel push", { url: "/products/c/d?panel=%2Fa%3Fx%3D1", products: "/c/d", panel: "/a?x=1", len: len0 + 3 });
    await d.back();
    await check("back (panel)", { url: "/products/c/d", products: "/c/d", panel: "/" });
    await d.back();
    await check("back", { url: "/products/b#h", products: "/b#h" });
    await d.forward();
    await check("forward", { url: "/products/c/d", products: "/c/d" });
    await d.click(PRODUCTS, "#back");
    await check("app back", { url: "/products/b#h", products: "/b#h" });
    await d.forward();
    await check("forward", { url: "/products/c/d", products: "/c/d" });
    await d.click(PRODUCTS, "#replace");
    await check("app replace", { url: "/products/r", products: "/r", len: len0 + 3 });
    await d.hostClick("#host-link");
    await check("host link", { url: "/products/9", products: "/9" });
    await d.back();
    const kept = await check("back after host link", { url: "/products/r", products: "/r" });
    if (kept.frames.join() !== frames) out.errors.push("the bound frames were created again: " + frames + " → " + kept.frames.join());
    await d.reload();
    await check("reload", { url: "/products/r", products: "/r", panel: "/" });
    await d.back();
    await check("back after reload", { url: "/products/b#h", products: "/b#h" });
    await d.forward();
    await check("forward after reload", { url: "/products/r", products: "/r" });
    if (t.blocker) {
      await d.top("(window.__rb.block = true)");
      await d.back();
      await d.wait(700);
      await check("back while blocked (stays)", { url: "/products/r", products: "/r" });
      await d.top("(window.__rb.block = false)");
      await d.back();
      await check("back after unblock", { url: "/products/b#h", products: "/b#h" });
    }
    if (t.rsc) {
      const after = out.steps.filter((s) => s.label.startsWith("app ") || s.label.startsWith("panel ")).flatMap((s) => s.rsc);
      if (after.length) out.errors.push("server requests after the app's navigations: " + after.join(", "));
    }
  } catch (e) {
    out.errors.push("scenario: " + String(e?.message ?? e).split("\n")[0]);
  }
  return out;
}

const STATE_EXPR = `(() => {
  const L = window.__rb ?? { events: [], mounts: 0 };
  const frame = (id) => document.querySelector('[data-graft-app="' + id + '"] iframe') ?? document.querySelector('graft-app[app-id="' + id + '"]')?.shadowRoot?.querySelector('iframe') ?? null;
  const frames = ["${PRODUCTS}", "${PANEL}"].map((id) => { const f = frame(id); return f ? (f.__tag ??= Math.random().toString(36).slice(2)) : null; });
  return { len: history.length, mounts: L.mounts, frames, events: (L.events ?? []).splice(0), blocked: L.blocked };
})()`;
