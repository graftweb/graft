// The templates of @graftweb/create in a real browser: each one scaffolded and served by Vite's dev server as
// `npm run dev` would serve it. The app templates in the simulated host at /__graft/dev, the host template with
// graftRuntime() as its runtime origin, the fullstack template with rootstock dev from a Rootstock checkout.
import { expect, test } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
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

// The Rootstock packages come from a built checkout (ROOTSTOCK_DIR) of the release the template depends on, so that
// the Graft packages they import are the workspace's.
const rootstockDir = process.env.ROOTSTOCK_DIR;
const ROOTSTOCK_PACKAGES = { worker: "rootstock", cli: "rootstock-cli", graft: "rootstock-graft", host: "rootstock-host", protocol: "rootstock-protocol", server: "rootstock-server" };

test.describe("fullstack template", () => {
  test.skip(!rootstockDir, "set ROOTSTOCK_DIR to a built checkout of graftweb/rootstock");
  let server: ViteDevServer | undefined;
  let rootstock: ChildProcess | undefined;
  let url: string;

  test.beforeAll(async () => {
    test.setTimeout(90_000);
    const dir = root + "fullstack";
    await rm(dir, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    await scaffold({ dir, template: "fullstack", id: "com.e2e.fullstack" });
    await mkdir(join(dir, "node_modules", "@graftweb"), { recursive: true });
    for (const [from, name] of Object.entries(ROOTSTOCK_PACKAGES)) await symlink(join(rootstockDir!, "packages", from), join(dir, "node_modules", "@graftweb", name), "dir");
    const bin = join(rootstockDir!, "packages", "cli", "dist", "bin.js");
    if (!existsSync(bin)) throw new Error(bin + " is missing: run npm run build in " + rootstockDir);
    // As npm run dev: rootstock dev on its default ports, which the template's vite.config.ts proxies.
    rootstock = spawn(process.execPath, [bin, "dev", "server", "--no-watchdog"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("rootstock dev did not deploy:\n" + output)), 60_000);
      const read = (chunk: Buffer) => {
        output += chunk;
        if (/deployed com\.e2e\.fullstack@/.test(output)) {
          clearTimeout(timer);
          ok();
        }
      };
      rootstock!.stdout!.on("data", read);
      rootstock!.stderr!.on("data", read);
      rootstock!.once("exit", (code) => fail(new Error("rootstock dev exited with " + code + ":\n" + output)));
    });
    server = await createServer({ root: dir, configFile: join(dir, "vite.config.ts"), logLevel: "silent", server: { port: 0, strictPort: false } });
    await server.listen();
    url = "http://localhost:" + (server.httpServer!.address() as { port: number }).port + "/";
  });
  test.afterAll(async () => {
    await server?.close();
    if (rootstock && rootstock.exitCode === null) {
      const exited = new Promise((ok) => rootstock!.once("exit", ok));
      rootstock.kill("SIGTERM");
      await exited;
    }
  });

  test("calls its backend through the simulated host, which gets tokens from rootstock dev", async ({ page }) => {
    await page.goto(url + "__graft/dev");
    const app = page.frameLocator("iframe");
    await expect(app.locator("#status")).toHaveText("0 notes", { timeout: 15_000 });
    await app.locator("#text").fill("kept by the backend");
    await app.locator("#add button").click();
    await expect(app.locator("#status")).toHaveText("1 note");
    await expect(app.locator("#notes li")).toHaveText(["kept by the backend"]);
    // A new page: the note comes back from the backend's database, not from the page.
    await page.reload();
    await expect(page.frameLocator("iframe").locator("#notes li")).toHaveText(["kept by the backend"], { timeout: 15_000 });
    await expect(page.locator("#log")).toContainText("rootstock.fetch");
  });
});
