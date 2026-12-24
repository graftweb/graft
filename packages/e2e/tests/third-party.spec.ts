// Browsers that block the runtime origin's storage in a third-party frame (docs/guide/runtime-unsupported.md):
// host.checkRuntime() tells before the user opens an app, and host.openTab runs the app in a tab of its own. The
// tests launch their own browsers with the settings, so they run once, in the chromium project.
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect, firefox, test } from "@playwright/test";
import type { BrowserContext, Page } from "@playwright/test";
import { chromiumDisabledFeatures } from "../src/browsers.js";

type Settled = { id: string; state: string; code: string; reason: string };
type Full = {
  install(files: Record<string, string>): Promise<{ appId: string; version: string }>;
  tryMount(appId: string): Promise<Settled>;
  checkRuntime(): Promise<{ frame: string; code?: string }>;
  armTab(appId: string): void;
  tab(): Promise<Settled> | undefined;
  call(id: string, method: string, ...args: unknown[]): Promise<unknown>;
  instanceState(id: string): { state: string };
};
declare const fullTest: Full;

test.skip(({ browserName }) => browserName !== "chromium", "launches its own browsers once");

const APP = "com.e2e.thirdparty";
const files = {
  "graft.json": JSON.stringify({ graft: 1, id: APP, version: "1.0.0" }),
  "index.html":
    '<!doctype html><meta charset="utf-8"><title>tp</title><script type="module">import { connect } from "/__graft/sdk/app.js";\n' +
    "const app = await connect();\n" +
    // Whether this document may set a cookie: a frame of a browser that blocks third-party cookies may not.
    "app.expose('tp.cookie', () => { document.cookie = 'tp=1; SameSite=None; Secure'; return document.cookie.includes('tp=1'); }, { allow: 'host' });\n" +
    "app.expose('tp.where', () => (window.parent !== window ? 'frame' : 'tab'), { allow: 'host' });\n" +
    "app.ready();</script>",
};

async function open(ctx: BrowserContext, baseURL: string): Promise<Page> {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(baseURL + "/full?tabMode=all");
  await expect(page).toHaveTitle("ready", { timeout: 15_000 });
  await page.evaluate((f) => fullTest.install(f), files);
  return page;
}

/** Click the host's button, which calls host.openTab, and wait for the app in its tab. */
async function openTab(ctx: BrowserContext, page: Page): Promise<{ popup: Page; result: Settled }> {
  await page.evaluate((a) => fullTest.armTab(a), APP);
  const [popup] = await Promise.all([ctx.waitForEvent("page"), page.click("#open-tab")]);
  const result = await page.evaluate(() => fullTest.tab()!);
  return { popup, result };
}

test("Chromium blocking third-party cookies: partitioned storage still runs apps in frames", async ({ baseURL }) => {
  const dir = await mkdtemp(join(tmpdir(), "graft-3p-"));
  try {
    await mkdir(join(dir, "Default"));
    await writeFile(join(dir, "Default", "Preferences"), JSON.stringify({ profile: { block_third_party_cookies: true, cookie_controls_mode: 1 } }));
    const ctx = await chromium.launchPersistentContext(dir, { channel: "chromium", args: [chromiumDisabledFeatures] });
    const page = await open(ctx, baseURL!);
    expect(await page.evaluate(() => fullTest.checkRuntime())).toEqual({ frame: "ok" });
    const m = await page.evaluate((a) => fullTest.tryMount(a), APP);
    expect(m).toMatchObject({ state: "ready", code: "" });
    expect(await page.evaluate((id) => fullTest.call(id, "tp.cookie"), m.id)).toBe(false);
    await ctx.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Firefox blocking all third-party cookies: frames fail with storage-blocked, a tab works", async ({ baseURL }) => {
  const browser = await firefox.launch({ firefoxUserPrefs: { "network.cookie.cookieBehavior": 1 } });
  const ctx = await browser.newContext();
  const page = await open(ctx, baseURL!);
  expect(await page.evaluate(() => fullTest.checkRuntime())).toMatchObject({ frame: "storage-blocked", code: "E_RUNTIME_UNSUPPORTED" });
  expect(await page.evaluate((a) => fullTest.tryMount(a), APP)).toMatchObject({ state: "crashed", code: "E_RUNTIME_UNSUPPORTED", reason: "storage-blocked" });
  const { popup, result } = await openTab(ctx, page);
  expect(result).toMatchObject({ state: "ready", code: "" });
  expect(await page.evaluate((id) => fullTest.call(id, "tp.where"), result.id)).toBe("tab");
  expect(await page.evaluate((id) => fullTest.call(id, "tp.cookie"), result.id)).toBe(true);
  // The user closes the tab: the instance ends.
  await popup.close();
  await expect.poll(() => page.evaluate((id) => fullTest.instanceState(id).state, result.id), { timeout: 5_000 }).toBe("terminated");
  await browser.close();
});

test("Firefox private window: apps run; without service workers there (older Firefox), both modes report sw-unavailable", async ({ baseURL }) => {
  // Firefox 132 had no service workers in private windows; Firefox 162 has them. The pref turns them off again.
  for (const sw of [true, false]) {
    const browser = await firefox.launch({ firefoxUserPrefs: { "browser.privatebrowsing.autostart": true, "dom.serviceWorkers.privateBrowsing.enabled": sw } });
    const ctx = await browser.newContext();
    const page = await open(ctx, baseURL!);
    if (sw) {
      expect(await page.evaluate(() => fullTest.checkRuntime())).toEqual({ frame: "ok" });
      expect(await page.evaluate((a) => fullTest.tryMount(a), APP)).toMatchObject({ state: "ready", code: "" });
    } else {
      expect(await page.evaluate(() => fullTest.checkRuntime())).toMatchObject({ frame: "sw-unavailable", code: "E_RUNTIME_UNSUPPORTED" });
      expect(await page.evaluate((a) => fullTest.tryMount(a), APP)).toMatchObject({ state: "crashed", code: "E_RUNTIME_UNSUPPORTED", reason: "sw-unavailable" });
      const { result } = await openTab(ctx, page);
      expect(result).toMatchObject({ code: "E_RUNTIME_UNSUPPORTED", reason: "sw-unavailable" });
    }
    await browser.close();
  }
});
