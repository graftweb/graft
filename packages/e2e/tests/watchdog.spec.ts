// The watchdog (policy.watchdog, docs/design/04 §SDK.8.4) with real busy and endless loops in an app.
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

type Full = {
  install(files: Record<string, string>): Promise<{ appId: string; version: string }>;
  mount(appId: string): Promise<{ id: string; frameId: string; state: string }>;
  call(id: string, method: string, ...args: unknown[]): Promise<unknown>;
  start(id: string, method: string, ...args: unknown[]): void;
  instanceState(id: string): { state: string; unresponsive: boolean; frame: boolean };
  resetPause(): void;
  state(): { watchdog: string[]; outcomes: string[]; longestPause: number };
};
declare const fullTest: Full;

const sdkApp = (id: string, script: string) => ({
  "graft.json": JSON.stringify({ graft: 1, id, version: "1.0.0" }),
  "index.html": '<!doctype html><meta charset="utf-8"><title>' + id + '</title><script type="module">import { connect } from "/__graft/sdk/app.js";\n' +
    "const app = await connect();\n" + script + "\napp.ready();</script>",
});

async function open(page: Page, query: string) {
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  const rt = process.env.GRAFT_E2E_RUNTIME;
  await page.goto("/full?" + query + (rt ? "&runtime=" + encodeURIComponent(rt) : ""));
  await expect(page).toHaveTitle("ready", { timeout: 15_000 });
}

test("a busy app is reported unresponsive, and responsive again when it is done", async ({ page }) => {
  await open(page, "watchdogMs=1000");
  await page.evaluate((f) => fullTest.install(f), sdkApp("com.e2e.busy", "app.expose('busy.for', (ms) => { const end = Date.now() + ms; while (Date.now() < end); return 'done'; });"));
  const m = await page.evaluate(() => fullTest.mount("com.e2e.busy"));
  await page.evaluate(() => fullTest.resetPause());
  await page.evaluate((id) => fullTest.start(id, "busy.for", 4000), m.id);
  await expect.poll(() => page.evaluate(() => fullTest.state().outcomes), { timeout: 15_000 }).toEqual(['busy.for "done"']);
  const s = await page.evaluate(() => fullTest.state());
  expect(await page.evaluate((id) => fullTest.instanceState(id), m.id)).toEqual({ state: "ready", unresponsive: false, frame: true });
  if (s.longestPause > 2000) {
    // The app ran in the host page's process and froze it too, so the host could not watch: WebKit, and Firefox
    // without Fission (Playwright's builds). docs/design/04 §SDK.8.4.
    test.info().annotations.push({ type: "shared process", description: "the host page was frozen for " + Math.round(s.longestPause) + " ms" });
    expect(s.watchdog).toEqual([]);
  } else {
    expect(s.watchdog).toEqual(["com.e2e.busy unresponsive", "com.e2e.busy responsive"]);
  }
});

test('an app in an endless loop is terminated with action "terminate"; the host and other apps keep working', async ({ page, browserName }) => {
  await open(page, "watchdogMs=1000&watchdogAction=terminate");
  await page.evaluate((f) => fullTest.install(f), sdkApp("com.e2e.spin", "app.expose('spin.forever', () => { for (;;); });"));
  await page.evaluate((f) => fullTest.install(f), sdkApp("com.e2e.echo", "app.expose('echo.twice', (x) => x + x);"));
  const spin = await page.evaluate(() => fullTest.mount("com.e2e.spin"));
  const echo = await page.evaluate(() => fullTest.mount("com.e2e.echo"));
  // Measure first whether an app shares the host page's process: then an endless loop would freeze this page for good.
  await page.evaluate((f) => fullTest.install(f), sdkApp("com.e2e.probe", "app.expose('busy.for', (ms) => { const end = Date.now() + ms; while (Date.now() < end); return 'done'; });"));
  const probe = await page.evaluate(() => fullTest.mount("com.e2e.probe"));
  await page.evaluate(() => fullTest.resetPause());
  await page.evaluate((id) => fullTest.call(id, "busy.for", 800), probe.id);
  test.skip((await page.evaluate(() => fullTest.state().longestPause)) > 500, "apps share the host page's process in " + browserName + ": an endless loop freezes the host");

  await page.evaluate((id) => fullTest.start(id, "spin.forever"), spin.id);
  await expect.poll(() => page.evaluate((id) => fullTest.instanceState(id), spin.id), { timeout: 15_000 }).toEqual({ state: "terminated", unresponsive: false, frame: false });
  const s = await page.evaluate(() => fullTest.state());
  expect(s.watchdog).toContain("com.e2e.spin unresponsive terminated");
  await expect.poll(() => page.evaluate(() => fullTest.state().outcomes)).toContainEqual(expect.stringMatching(/^spin\.forever E_/));
  expect(await page.evaluate((id) => fullTest.call(id, "echo.twice", "ab"), echo.id)).toBe("abab");
});
