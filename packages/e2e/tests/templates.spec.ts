// The templates of @graftweb/create in a real browser: each one scaffolded and served by Vite's dev server as
// `npm run dev` would serve it. The app templates in the simulated host at /__graft/dev, the host template with
// graftRuntime() as its runtime origin.
import { expect, test } from "@playwright/test";
import { mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer, type Plugin, type PluginOption, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import vue from "@vitejs/plugin-vue";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { scaffold, type Template } from "@graftweb/create";
import graft, { graftRuntime } from "@graftweb/vite-plugin";

// Inside the repository, so that the @graftweb packages resolve to the workspace's.
const root = fileURLToPath(new URL("../.templates/", import.meta.url));

async function serve(template: Template, plugins: PluginOption[]): Promise<{ server: ViteDevServer; url: string }> {
  const dir = root + template;
  await rm(dir, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  await scaffold({ dir, template, id: "com.e2e." + template });
  const server = await createServer({ root: dir, configFile: false, logLevel: "silent", server: { port: 0, strictPort: false }, build: { target: "es2022" }, plugins });
  await server.listen();
  const address = server.httpServer!.address() as { port: number };
  return { server, url: "http://localhost:" + address.port + "/" };
}

for (const [template, plugin] of [["react", react], ["vue", vue], ["svelte", svelte]] as [Template, () => Plugin | Plugin[]][]) {
  test.describe(template + " template", () => {
    let dev: Awaited<ReturnType<typeof serve>>;
    test.beforeAll(async () => {
      dev = await serve(template, [plugin(), graft()]);
    });
    test.afterAll(async () => {
      await dev?.server.close();
    });

    test("connects in the simulated host, calls it and keeps a note", async ({ page }) => {
      await page.goto(dev.url + "__graft/dev");
      const app = page.frameLocator("iframe");
      await expect(app.locator("#greeting")).toHaveText("Hello, com.e2e." + template + "!", { timeout: 15_000 });
      const note = app.locator("#note");
      await expect(note).toBeEnabled();
      await note.click();
      await note.fill("kept");
      await expect(note).toHaveValue("kept");
      await app.locator("#save").click();
      await page.waitForTimeout(500);
      // The app again: the note comes back from the simulated host's storage (in memory, as long as the page lasts).
      await app.locator("body").evaluate(() => location.reload());
      await expect(app.locator("#greeting")).toHaveText("Hello, com.e2e." + template + "!", { timeout: 15_000 });
      await expect(app.locator("#note")).toHaveValue("kept");
    });
  });
}

test.describe("host template", () => {
  let dev: Awaited<ReturnType<typeof serve>>;
  test.beforeAll(async () => {
    dev = await serve("host", [graftRuntime()]);
  });
  test.afterAll(async () => {
    await dev?.server.close();
  });

  test("installs its app on the dev server's runtime origin, mounts and calls it", async ({ page }) => {
    await page.goto(dev.url);
    await expect(page.locator("#status")).toHaveText("ready", { timeout: 20_000 });
    await expect(page.frameLocator("#slot iframe").locator("#greeting")).toHaveText("Hello, host!");
    await expect(page.locator("#log")).toContainText("demo.greet from com.e2e.host.hello");
    await page.click("#ping");
    await expect(page.locator("#log")).toContainText("app.ping → pong");
  });
});
