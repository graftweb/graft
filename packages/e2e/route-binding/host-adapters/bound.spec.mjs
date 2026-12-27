import { expect, test } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { targets } from "./targets.mjs";

// Each host page binds the test app "products" to /products (hostParams lang) and "panel" to ?panel=, through its
// router's adapter. The test drives the apps in their frames and the browser, and checks after every step the host
// URL, the route each app shows, the host's history length, and that the bound frames were not created again.
const only = process.env.TARGETS ? process.env.TARGETS.split(",") : null;
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
const PRODUCTS = "com.e2e.ha.products";
const PANEL = "com.e2e.ha.panel";
/** Host URLs compared as the binding compares them: the query parameters decoded (vue-router writes ?panel=/a?x=1). */
const sameUrl = (a, b) => {
  const x = new URL(a, "http://h.invalid");
  const y = new URL(b, "http://h.invalid");
  return x.pathname === y.pathname && x.hash === y.hash && JSON.stringify([...x.searchParams]) === JSON.stringify([...y.searchParams]);
};
const frameOf = (page, appId) => page.frameLocator(`[data-graft-app="${appId}"] iframe, graft-app[app-id="${appId}"] iframe`);

for (const t of targets.filter((t) => !only || only.includes(t.name))) {
  test(t.name, async ({ page, browserName }) => {
    const p = t.prefix ?? "";
    const out = { target: t.name, browser: browserName, steps: [], errors: [] };
    const rsc = [];
    page.on("pageerror", (e) => out.errors.push(String(e)));
    page.on("request", (r) => {
      const h = r.headers();
      if (h["rsc"] || h["next-router-state-tree"] || r.url().includes("_rsc=")) rsc.push(r.method() + " " + r.url());
    });
    const products = frameOf(page, PRODUCTS);
    const panel = frameOf(page, PANEL);
    const route = async (f) => (await f.locator("#where").textContent({ timeout: 10_000 }).catch(() => null)) ?? "(none)";
    const hostUrl = () => page.evaluate(() => location.pathname + location.search + location.hash);
    let fails = 0;
    /** One step: wait until the host URL and the apps' routes are as expected (or 5 s), then record them. */
    const check = async (label, want) => {
      const url = p + want.url;
      const deadline = Date.now() + 5000;
      let got;
      for (;;) {
        got = { url: await hostUrl(), products: await route(products), panel: await route(panel) };
        const ok = sameUrl(got.url, url) && (want.products === undefined || got.products === want.products) && (want.panel === undefined || got.panel === want.panel);
        if (ok || Date.now() > deadline) break;
        await page.waitForTimeout(100);
      }
      await page.waitForTimeout(150);
      const s = await page.evaluate(() => {
        const L = window.__rb;
        const frames = [...document.querySelectorAll("iframe")].map((f) => (f.__tag ??= Math.random().toString(36).slice(2)));
        return { len: history.length, mounts: L.mounts, frames, events: L.events.splice(0), blocked: L.blocked, note: L.note };
      });
      const step = { label, want: { ...want, url }, got, ...s, rsc: rsc.splice(0) };
      step.ok = sameUrl(got.url, url) && (want.products === undefined || got.products === want.products) && (want.panel === undefined || got.panel === want.panel) && (want.len === undefined || s.len === want.len);
      step.known = !step.ok && !!t.known?.[browserName]?.includes(label);
      if (!step.ok && !step.known) fails++;
      out.steps.push(step);
      return step;
    };
    const click = async (f, sel) => {
      await f.locator(sel).click();
    };
    const back = () => page.goBack({ waitUntil: "commit", timeout: 3000 }).catch(() => {});
    const forward = () => page.goForward({ waitUntil: "commit", timeout: 3000 }).catch(() => {});

    try {
      if (t.session) await page.addInitScript((s) => { for (const [k, v] of Object.entries(s)) sessionStorage.setItem(k, v); }, t.session);
      await page.goto(t.origin + p + "/products/a?x=1");
      const first = "/products/a?x=1";
      // A deep link: the app starts at the route the host URL gives.
      const s0 = await check("deep link", { url: first, products: "/a?x=1", panel: "/" });
      const len0 = s0.len;
      const frames = s0.frames.join();
      await click(products, "#to-b");
      await check("app push", { url: "/products/b#h", products: "/b#h", len: len0 + 1 });
      await click(products, "#to-c");
      await check("app push", { url: "/products/c/d", products: "/c/d", len: len0 + 2 });
      await click(panel, "#to-a");
      await check("panel push", { url: "/products/c/d?panel=%2Fa%3Fx%3D1", products: "/c/d", panel: "/a?x=1", len: len0 + 3 });
      await back();
      await check("back (panel)", { url: "/products/c/d", products: "/c/d", panel: "/" });
      await back();
      await check("back", { url: "/products/b#h", products: "/b#h" });
      await forward();
      await check("forward", { url: "/products/c/d", products: "/c/d" });
      await click(products, "#back");
      await check("app back", { url: "/products/b#h", products: "/b#h" });
      await forward();
      await check("forward", { url: "/products/c/d", products: "/c/d" });
      await click(products, "#replace");
      await check("app replace", { url: "/products/r", products: "/r", len: len0 + 3 });
      await page.click("#host-link");
      await check("host link", { url: "/products/9", products: "/9" });
      await back();
      await check("back after host link", { url: "/products/r", products: "/r" });
      const before = (await check("frames kept", { url: "/products/r" })).frames.join();
      if (before !== frames) out.errors.push("the bound frames were created again: " + frames + " → " + before);
      await page.reload();
      await check("reload", { url: "/products/r", products: "/r", panel: "/" });
      await back();
      await check("back after reload", { url: "/products/b#h", products: "/b#h" });
      await forward();
      await check("forward after reload", { url: "/products/r", products: "/r" });
      if (t.blocker) {
        await page.evaluate(() => (window.__rb.block = true));
        await back();
        await page.waitForTimeout(700);
        await check("back while blocked (stays)", { url: "/products/r", products: "/r" });
        await page.evaluate(() => (window.__rb.block = false));
        await back();
        await check("back after unblock", { url: "/products/b#h", products: "/b#h" });
      }
      if (t.rsc) {
        const after = out.steps.filter((s) => s.label.startsWith("app ") || s.label.startsWith("panel ")).flatMap((s) => s.rsc);
        if (after.length) out.errors.push("server requests after the app's navigations: " + after.join(", "));
      }
    } catch (e) {
      out.errors.push("test: " + String(e));
    }
    writeFileSync(new URL("./results/" + t.name + "." + browserName + ".json", import.meta.url), JSON.stringify(out, null, 2));
    expect.soft(out.errors, "errors").toEqual([]);
    expect(fails, out.steps.filter((s) => !s.ok && !s.known).map((s) => s.label + ": " + JSON.stringify(s.got) + " len " + s.len).join("; ")).toBe(0);
  });
}
