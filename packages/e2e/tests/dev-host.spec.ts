// @graftweb/vite-plugin's simulated host at /__graft/dev, served by Vite's dev server as `npm run dev` serves it: by
// default the app runs on its own origin, {app}.localhost, with the CSP, sandbox and headers a host gives it.
import { expect, test, type Page } from "@playwright/test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import graft, { type GraftPluginOptions } from "@graftweb/vite-plugin";

// Inside the repository, so that the @graftweb packages resolve to the workspace's.
const root = fileURLToPath(new URL("../.dev-host/", import.meta.url));

const files: Record<string, string> = {
  "graft.json": JSON.stringify({ graft: 1, id: "com.e2e.devhost", version: "1.0.0", name: "Dev host", permissions: { forms: true, modals: false, popups: false, downloads: false } }),
  "index.html": '<!doctype html><title>app</title><p id="status">loading</p><script type="module" src="/main.js"></script>',
  "main.js": `import { connect } from "@graftweb/app";
const app = await connect();
app.expose("t.origin", () => location.origin);
app.expose("t.fetch", (url) => fetch(url).then(() => "ok", () => "blocked"));
app.expose("t.context", () => ({ theme: app.context.theme ?? null, locale: app.context.locale ?? null, params: app.context.params, scheme: document.documentElement.dataset.graftTheme ?? null }));
app.ready();
document.getElementById("status").textContent = "ready";
`,
};

async function serve(name: string, dev: GraftPluginOptions["dev"]): Promise<{ server: ViteDevServer; url: string }> {
  const dir = root + name;
  await rm(dir, { recursive: true, force: true });
  for (const [p, c] of Object.entries(files)) {
    await mkdir(dir, { recursive: true });
    await writeFile(dir + "/" + p, c);
  }
  const server = await createServer({ root: dir, configFile: false, logLevel: "silent", server: { port: 0 }, plugins: [graft({ dev })] });
  await server.listen();
  return { server, url: "http://localhost:" + (server.httpServer!.address() as { port: number }).port };
}

/** Calls an app method through the dev host's form; resolves to what the log shows of its result. */
async function call(page: Page, method: string, args: unknown[] = []): Promise<unknown> {
  // A result's line: "<time> = <JSON>" (messages are "<time> ← ...").
  const results = page.locator("#log .in", { hasText: /^[^←]* = / });
  const before = await results.count();
  await page.getByPlaceholder("app method").fill(method);
  await page.getByPlaceholder("arguments as a JSON array").fill(JSON.stringify(args));
  await page.getByRole("button", { name: "Call", exact: true }).click();
  await expect(results).toHaveCount(before + 1);
  return JSON.parse((await results.nth(before).textContent())!.replace(/^[^←]*? = /, ""));
}

async function open(page: Page, url: string): Promise<void> {
  const hmr = page.waitForEvent("console", (m) => m.text().includes("[vite] connected"));
  await page.goto(url + "/__graft/dev");
  await expect(page.frameLocator("iframe").locator("#status")).toHaveText("ready", { timeout: 15_000 });
  await expect(page.locator("#state")).toHaveText(/^ready/);
  // Vite's client in the app's frame reached the dev server (its CSP allows the WebSocket of 'self').
  await hmr;
}

test.describe("the app on its own origin (default)", () => {
  let dev: Awaited<ReturnType<typeof serve>>;
  test.beforeAll(async () => {
    dev = await serve("subdomain", undefined);
  });
  test.afterAll(async () => {
    await dev?.server.close();
  });

  test("runs on {app}.localhost with its grant's frame attributes, CSP and headers", async ({ page }) => {
    const port = new URL(dev.url).port;
    const responses: Record<string, string>[] = [];
    page.on("response", (r) => {
      if (new URL(r.url()).hostname.endsWith(".localhost") && new URL(r.url()).pathname === "/") responses.push(r.headers());
    });
    await open(page, dev.url);
    const origin = (await call(page, "t.origin")) as string;
    expect(origin).toMatch(new RegExp("^http://[a-z2-7]{26}\\.localhost:" + port + "$"));
    const frame = page.locator("iframe");
    await expect(frame).toHaveAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
    await expect(frame).toHaveAttribute("src", origin + "/");
    expect(responses[0]?.["content-security-policy"]).toContain("frame-ancestors " + dev.url);
    // The dev host's origin is another origin: its CSP lets the app reach only its own.
    expect(await call(page, "t.fetch", [dev.url + "/__graft/env.json"])).toBe("blocked");
    expect(await call(page, "t.fetch", ["/__graft/env.json"])).toBe("ok");
    // Reload app: the frame's document again, the instance gets it.
    await page.getByRole("button", { name: "Reload app" }).click();
    await expect(page.locator("#state")).toHaveText(/^ready \(document 2\)/, { timeout: 15_000 });
  });

  test("the context panel changes the theme, locale and params as host.setContext does", async ({ page }) => {
    await open(page, dev.url);
    expect(await call(page, "t.context")).toEqual({ theme: null, locale: null, params: {}, scheme: null });
    await page.getByPlaceholder("locale").fill("zh-CN");
    await page.getByPlaceholder("theme tokens").fill('{"primary":"#2563eb"}');
    await page.getByPlaceholder("params as a JSON object").fill('{"orderId":"42"}');
    // Choosing a theme sets the context at once, with what the other fields hold.
    await page.getByLabel("theme").selectOption("dark");
    await expect(page.locator("iframe")).toHaveCSS("color-scheme", "dark");
    await expect.poll(() => call(page, "t.context")).toEqual({ theme: { mode: "dark", tokens: { primary: "#2563eb" } }, locale: "zh-CN", params: { orderId: "42" }, scheme: "dark" });
    // The frame's next document has the theme before it connects.
    expect(await page.locator("iframe").evaluate((f) => (f as HTMLIFrameElement).name)).toContain('"ctx":{"theme":"dark","locale":"zh-CN"}');
    await page.getByLabel("theme").selectOption("");
    await expect.poll(async () => ((await call(page, "t.context")) as { theme: unknown }).theme).toBeNull();
    await expect(page.locator("iframe")).not.toHaveCSS("color-scheme", "dark");
  });
});

test.describe('appOrigin "same"', () => {
  let dev: Awaited<ReturnType<typeof serve>>;
  test.beforeAll(async () => {
    dev = await serve("same", { appOrigin: "same" });
  });
  test.afterAll(async () => {
    await dev?.server.close();
  });

  test("runs on the dev host's origin", async ({ page }) => {
    await open(page, dev.url);
    expect(await call(page, "t.origin")).toBe(dev.url);
    expect(await page.locator("iframe").getAttribute("sandbox")).toBeNull();
    expect(await call(page, "t.fetch", [dev.url + "/__graft/env.json"])).toBe("ok");
  });
});
