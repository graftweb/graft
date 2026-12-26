import { test } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { targets } from "./targets.mjs";

const only = process.env.TARGETS ? process.env.TARGETS.split(",") : null;
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });

for (const t of targets.filter((t) => !only || only.includes(t.name))) {
  test(t.name, async ({ page, browserName }) => {
    const p = t.prefix ?? "";
    const out = { target: t.name, browser: browserName, steps: [], rsc: [], errors: [] };
    const rsc = [];
    page.on("pageerror", (e) => out.errors.push(String(e)));
    page.on("request", (r) => {
      const h = r.headers();
      if (h["rsc"] || h["next-router-state-tree"] || r.url().includes("_rsc=")) rsc.push(r.method() + " " + r.url());
    });
    const settle = () => page.waitForTimeout(300);
    const snap = async (label, expectUrl) => {
      if (expectUrl) await page.waitForFunction((u) => location.pathname + location.search + location.hash === u, expectUrl, { timeout: 3000 }).catch(() => {});
      await settle();
      const s = await page.evaluate(() => {
        const L = window.__lab;
        const c = L.adapter.current();
        const ev = L.events.splice(0);
        return { url: c.pathname + c.search + c.hash, slot: c.state ?? null, events: ev.map((e) => e.kind + " " + e.url + (e.state ? " s=" + JSON.stringify(e.state.state) : "")), mounts: L.mounts, frames: L.frames.length, pageMounts: L.pageMounts, params: L.params, note: L.note, raw: JSON.stringify(history.state)?.slice(0, 300) };
      });
      s.label = label;
      s.expectUrl = expectUrl ?? null;
      s.urlOk = !expectUrl || s.url === expectUrl;
      s.rsc = rsc.splice(0);
      out.steps.push(s);
      return s;
    };
    const nav = (url, replace, s) =>
      page.evaluate(([u, r, s]) => window.__lab.adapter.navigate(u, { replace: r, state: { v: 1, app: "lab", route: u, state: s, n: 1 } }), [p + url, replace, s]);

    try {
      await page.goto(t.origin + p + "/products/1" + (t.query ?? ""));
      await page.waitForFunction(() => window.__lab && window.__lab.adapter, null, { timeout: 15000 });
      const first = p + "/products/1" + (t.query ?? "");
      await snap("load", first);
      await nav("/products/2", false, { s: 2 });
      await snap("push /products/2", p + "/products/2");
      await nav("/products/3", false, { s: 3 });
      await snap("push /products/3", p + "/products/3");
      await nav("/products/3?x=1#h", true, { s: "3b" });
      await snap("replace /products/3?x=1#h", p + "/products/3?x=1#h");
      await page.goBack({ waitUntil: "commit", timeout: 3000 }).catch(() => {});
      await snap("back", p + "/products/2");
      await page.goBack({ waitUntil: "commit", timeout: 3000 }).catch(() => {});
      await snap("back", first);
      await page.goForward({ waitUntil: "commit", timeout: 3000 }).catch(() => {});
      await snap("forward", p + "/products/2");
      await page.goForward({ waitUntil: "commit", timeout: 3000 }).catch(() => {});
      await snap("forward", p + "/products/3?x=1#h");
      await page.click("#host-link");
      await snap("host link", p + "/products/9");
      await page.goBack({ waitUntil: "commit", timeout: 3000 }).catch(() => {});
      await snap("back after host link", p + "/products/3?x=1#h");
      await page.reload();
      await page.waitForFunction(() => window.__lab && window.__lab.adapter, null, { timeout: 15000 });
      await snap("reload", p + "/products/3?x=1#h");
      await page.goBack({ waitUntil: "commit", timeout: 3000 }).catch(() => {});
      await snap("back after reload", p + "/products/2");
      if (t.blocker) {
        await page.goForward({ waitUntil: "commit", timeout: 3000 }).catch(() => {});
        await snap("forward", p + "/products/3?x=1#h");
        await page.evaluate(() => (window.__lab.block = true));
        await page.goBack({ waitUntil: "commit", timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(700);
        await snap("back while blocked (expect to stay)", p + "/products/3?x=1#h");
        await page.evaluate(() => (window.__lab.block = false));
        await page.goBack({ waitUntil: "commit", timeout: 3000 }).catch(() => {});
        await snap("back after unblock", p + "/products/2");
        await page.goForward({ waitUntil: "commit", timeout: 3000 }).catch(() => {});
        await snap("forward after unblock", p + "/products/3?x=1#h");
      }
    } catch (e) {
      out.errors.push("test: " + String(e));
    }
    writeFileSync(new URL("./results/" + t.name + "." + browserName + ".json", import.meta.url), JSON.stringify(out, null, 2));
  });
}
