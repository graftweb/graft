// The whole stack: createHost on the host page, connect() from the runtime's /__graft/sdk/app.js in the apps.
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

type Full = {
  install(files: Record<string, string>): Promise<{ appId: string; version: string }>;
  mount(appId: string, o?: { route?: string }): Promise<{ id: string; frameId: string; state: string }>;
  call(id: string, method: string, ...args: unknown[]): Promise<unknown>;
  hibernate(id: string): Promise<string>;
  resume(id: string): Promise<{ state: string; src: string }>;
  state(): { calls: string[]; states: string[] };
};
declare const fullTest: Full;

const sdkApp = (id: string, version: string, script: string, manifest: object = {}) => ({
  "graft.json": JSON.stringify({ graft: 1, id, version, ...manifest }),
  "index.html": '<!doctype html><meta charset="utf-8"><title>' + id + '</title><h1 id="v">' + version + "</h1>" +
    '<p id="out"></p><script type="module">import { connect } from "/__graft/sdk/app.js";\n' + script + "</script>",
});

async function open(page: Page) {
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  if (process.env.GRAFT_E2E_TRACE) {
    page.on("response", (r) => { if (r.request().isNavigationRequest() || r.status() >= 400) console.log("res", r.status(), r.fromServiceWorker() ? "sw" : "net", r.url()); });
    page.on("console", (m) => console.log("console", m.text()));
  }
  await page.goto("/full");
  await expect(page).toHaveTitle("ready", { timeout: 15_000 });
}

test("an app connects, calls the host and is called by it", async ({ page }) => {
  await open(page);
  await page.evaluate((f) => fullTest.install(f), sdkApp("com.e2e.echo", "1.0.0", [
    "const app = await connect();",
    "app.expose('echo.twice', (x) => x + x);",
    "document.getElementById('out').textContent = await app.call('host', 'e2e.greet', 'echo');",
    "app.ready();",
  ].join("\n")));
  const m = await page.evaluate(() => fullTest.mount("com.e2e.echo"));
  expect(m.state).toBe("ready");
  expect(await page.evaluate((id) => fullTest.call(id, "echo.twice", "ab"), m.id)).toBe("abab");
  const frame = page.frameLocator("#" + m.frameId);
  await expect(frame.locator("#out")).toHaveText("hello echo");
  expect((await page.evaluate(() => fullTest.state())).calls).toEqual(["greet echo from com.e2e.echo"]);
});

test("one app calls another through the host", async ({ page }) => {
  await open(page);
  await page.evaluate((f) => fullTest.install(f), sdkApp("com.e2e.provider", "1.0.0", [
    "const app = await connect();",
    "app.expose('provider.add', (a, b, ctx) => ({ sum: a + b, caller: ctx.caller.appId }), { allow: '*' });",
    "app.ready();",
  ].join("\n")));
  await page.evaluate((f) => fullTest.install(f), sdkApp("com.e2e.consumer", "1.0.0", [
    "const app = await connect();",
    "app.expose('consumer.run', async () => app.call('com.e2e.provider', 'provider.add', 2, 3));",
    "app.ready();",
  ].join("\n")));
  await page.evaluate(() => fullTest.mount("com.e2e.provider"));
  const c = await page.evaluate(() => fullTest.mount("com.e2e.consumer"));
  expect(await page.evaluate((id) => fullTest.call(id, "consumer.run"), c.id)).toEqual({ sum: 5, caller: "com.e2e.consumer" });
});

test("hibernate and resume reopen the app directly", async ({ page }) => {
  await open(page);
  await page.evaluate((f) => fullTest.install(f), sdkApp("com.e2e.sleepy", "1.0.0", "const app = await connect(); app.expose('s.ping', () => 'pong'); app.ready();"));
  const m = await page.evaluate(() => fullTest.mount("com.e2e.sleepy", { route: "/a/b" }));
  expect(await page.evaluate((id) => fullTest.hibernate(id), m.id)).toBe("hibernated");
  const r = await page.evaluate((id) => fullTest.resume(id), m.id);
  expect(r.state).toBe("ready");
  expect(r.src).not.toContain("/__graft/init");
  expect(await page.evaluate((id) => fullTest.call(id, "s.ping"), m.id)).toBe("pong");
});
