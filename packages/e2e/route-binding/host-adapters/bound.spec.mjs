import { expect, test } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { scenario } from "./scenario.mjs";
import { targets } from "./targets.mjs";

// The scenario (scenario.mjs) for every host page in Playwright's three engines; results/<target>.<browser>.json.
const only = process.env.TARGETS ? process.env.TARGETS.split(",") : null;
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });

for (const t of targets.filter((t) => !only || only.includes(t.name))) {
  test(t.name, async ({ page, browserName }) => {
    const errors = [];
    const rsc = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("request", (r) => {
      const h = r.headers();
      if (h["rsc"] || h["next-router-state-tree"] || r.url().includes("_rsc=")) rsc.push(r.method() + " " + r.url());
    });
    const frame = (appId) => page.frameLocator(`[data-graft-app="${appId}"] iframe, graft-app[app-id="${appId}"] iframe`);
    const driver = {
      goto: (url) => page.goto(url),
      setSession: (_origin, values) => page.addInitScript((s) => { for (const [k, v] of Object.entries(s)) sessionStorage.setItem(k, v); }, values),
      top: (js) => page.evaluate(js),
      route: (appId) => frame(appId).locator("#where").textContent({ timeout: 10_000 }).catch(() => null),
      click: (appId, css) => frame(appId).locator(css).click(),
      hostClick: (css) => page.click(css),
      back: () => page.goBack({ waitUntil: "commit", timeout: 3000 }).catch(() => {}),
      forward: () => page.goForward({ waitUntil: "commit", timeout: 3000 }).catch(() => {}),
      reload: () => page.reload(),
      wait: (ms) => page.waitForTimeout(ms),
      rsc: () => rsc.splice(0),
    };
    const out = await scenario(driver, t, browserName);
    out.errors.push(...errors);
    writeFileSync(new URL("./results/" + t.name + "." + browserName + ".json", import.meta.url), JSON.stringify({ target: t.name, browser: browserName, ...out }, null, 2));
    expect.soft(out.errors, "errors").toEqual([]);
    const bad = out.steps.filter((s) => !s.ok && !s.known);
    expect(bad.length, bad.map((s) => s.label + ": " + JSON.stringify(s.got) + " len " + s.len).join("; ")).toBe(0);
  });
}
