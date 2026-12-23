// The examples of the repository as end-to-end scenarios (examples/README.md): the demo host page and its two apps.
import { expect, test } from "@playwright/test";
import type { FrameLocator, Page } from "@playwright/test";

const NOTES = "dev.graft.example.notes";
const ORDERS = "dev.graft.example.orders";

async function open(page: Page) {
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  page.on("crash", () => console.log("page crashed"));
  page.on("framedetached", (fr) => console.log("frame detached", fr.url()));
  page.on("framenavigated", (fr) => { if (process.env.GRAFT_E2E_TRACE) console.log("frame navigated", fr.url()); });
  if (process.env.GRAFT_E2E_TRACE) {
    page.on("response", (r) => { if (r.request().isNavigationRequest() || r.status() >= 400) console.log("res", r.status(), r.fromServiceWorker() ? "sw" : "net", r.url()); });
    page.on("console", (m) => console.log("console", m.text().slice(0, 200)));
  }
  const rt = process.env.GRAFT_E2E_RUNTIME;
  await page.goto("/examples/host/" + (rt ? "?runtime=" + encodeURIComponent(rt) : ""));
  await expect(page.locator("#status")).toHaveText("ready", { timeout: 15_000 });
}
const log = (page: Page) => page.locator("#log");
const notes = (page: Page): FrameLocator => page.frameLocator("#notes iframe");
const orders = (page: Page): FrameLocator => page.frameLocator("#orders iframe");

test.afterEach(async ({ page }, info) => {
  if (info.status !== info.expectedStatus) console.log("host log:\n" + (await page.locator("#log").innerText().catch(() => "")));
});

async function installAndMount(page: Page) {
  await open(page);
  await page.click("#install");
  await expect(log(page)).toContainText("installed " + ORDERS, { timeout: 15_000 });
  await page.click("#mount-notes");
  await expect(notes(page).locator("#overdue")).toHaveText("Globex: 540, Initech: 75", { timeout: 15_000 });
  await page.click("#mount-orders");
  await expect(log(page)).toContainText("orders.count → 3", { timeout: 15_000 });
}

test("install, cold start, calls and events", async ({ page }) => {
  await installAndMount(page);
  await expect(notes(page).locator("#who")).toHaveText("· Graft host demo · hello");
  await expect(orders(page).locator("#list li")).toHaveCount(3);
  // A host event reaches the subscribers.
  await page.click("#emit");
  await expect(notes(page).locator("#overdue")).toHaveText("Globex: 550, Initech: 75");
  // An app calls a host method; the host sees who called.
  await orders(page).locator("#list a", { hasText: "Globex" }).click();
  await expect(orders(page).locator("#detail")).toContainText('"customer":"Globex"');
  await expect(log(page)).toContainText("demo.getOrder from " + ORDERS + " 2");
  await expect(log(page)).toContainText("orders.selected from " + ORDERS);
  await expect(log(page)).toContainText("route " + ORDERS + " /orders/2");
});

test("a cancelable event: one app vetoes, then allows", async ({ page }) => {
  await installAndMount(page);
  await page.click("#delete");
  await expect(log(page)).toContainText("delete vetoed: order 2 is overdue");
  await orders(page).locator("#protect").uncheck();
  await page.click("#delete");
  await expect(log(page)).toContainText("delete allowed");
});

test("storage survives a reload of the app; snapshots survive hibernation", async ({ page, browserName }) => {
  test.fixme(browserName === "firefox", "Firefox: a file the app writes reads back empty on the host (storage data plane)");
  await installAndMount(page);
  await notes(page).locator("#text").fill("remember this");
  await notes(page).locator("#save").click();
  await page.waitForTimeout(300);
  // Reload the notes app from its host: the file comes back from the host's storage.
  await page.evaluate(async (id) => {
    const host = (globalThis as unknown as { graftDemo: { host: { instances: Map<string, { appId: string; reload(): Promise<void> }> } } }).graftDemo.host;
    for (const i of host.instances.values()) if (i.appId === id) await i.reload();
  }, NOTES);
  await expect(notes(page).locator("#text")).toHaveValue("remember this", { timeout: 15_000 });
  // Unsaved text is handed over as a snapshot across hibernate/resume.
  await notes(page).locator("#text").fill("unsaved draft");
  await page.click("#hibernate");
  await expect(page.locator("#notes iframe")).toHaveCount(0);
  await page.click("#resume");
  await expect(notes(page).locator("#text")).toHaveValue("unsaved draft", { timeout: 15_000 });
});

test("upgrade while running, then uninstall with a runtime purge", async ({ page }) => {
  await installAndMount(page);
  const next = await page.evaluate(async () => {
    const list: string[] = await (await fetch("../apps/vite-orders/dist/files.json")).json();
    const files: Record<string, Uint8Array> = {};
    for (const name of list) files[name] = new Uint8Array(await (await fetch("../apps/vite-orders/dist/" + name)).arrayBuffer());
    const m = JSON.parse(new TextDecoder().decode(files["graft.json"]));
    m.version = "0.2.0";
    files["graft.json"] = new TextEncoder().encode(JSON.stringify(m));
    const host = (globalThis as unknown as { graftDemo: { host: { apps: { install(s: unknown): Promise<{ activeVersion: string }> } } } }).graftDemo.host;
    return (await host.apps.install({ files })).activeVersion;
  });
  expect(next).toBe("0.2.0");
  await expect(orders(page).locator("#detail")).toHaveText("Version 0.2.0 is installed; reload to use it.", { timeout: 15_000 });

  const after = await page.evaluate(async (id) => {
    const host = (globalThis as unknown as { graftDemo: { host: { apps: { uninstall(id: string, o: object): Promise<void>; list(): Promise<{ appId: string }[]> } } } }).graftDemo.host;
    await host.apps.uninstall(id, { purgeRuntime: true });
    return (await host.apps.list()).map((a) => a.appId);
  }, NOTES);
  expect(after).toEqual([ORDERS]);
  await expect(page.locator("#notes iframe")).toHaveCount(0, { timeout: 15_000 });
});
