import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { build, createServer, type ViteDevServer } from "vite";
import { checkPackage } from "@graftweb/pack";
import graft, { appIdFromPackageName } from "../src/index.js";

let dir: string | undefined;
let link: string | undefined;
let server: ViteDevServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  if (link) await rm(link, { force: true });
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = link = undefined;
});

async function project(files: Record<string, string>): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), "graft-vite-"));
  for (const [p, c] of Object.entries(files)) {
    await mkdir(join(dir, p, ".."), { recursive: true });
    await writeFile(join(dir, p), c);
  }
  return dir;
}

const html = '<!doctype html><title>t</title><script type="module" src="/main.js"></script>';
const manifest = { graft: 1, id: "dev.graft.test.vite", version: "0.3.0", name: "Vite test" };

describe("build", () => {
  test("writes graft.json and a .graft that a host accepts", async () => {
    const root = await project({ "index.html": html, "main.js": "document.title = 'x';", "public/graft.json": JSON.stringify(manifest) });
    await build({ root, configFile: false, logLevel: "silent", plugins: [graft({ manifest: { description: "built" } })] });
    const written = JSON.parse(await readFile(join(root, "dist/graft.json"), "utf8"));
    expect(written).toMatchObject({ id: "dev.graft.test.vite", description: "built" });
    const pkg = await readFile(join(root, "dev.graft.test.vite-0.3.0.graft"));
    const r = await checkPackage(new Uint8Array(pkg));
    expect(r.ok).toBe(true);
    if (r.ok) expect(Object.keys(r.index.files)).toEqual(expect.arrayContaining(["/index.html", "/graft.json"]));
  }, 30_000);

  test("without graft.json the manifest comes from package.json", async () => {
    const root = await project({ "index.html": html, "main.js": "", "package.json": JSON.stringify({ name: "@acme/hello-app", version: "1.2.3" }) });
    await build({ root, configFile: false, logLevel: "silent", plugins: [graft({ out: "out/app.graft" })] });
    const r = await checkPackage(new Uint8Array(await readFile(join(root, "out/app.graft"))));
    expect(r.ok && r.index.appId).toBe("acme.hello-app");
    expect(r.ok && r.index.version).toBe("1.2.3");
  }, 30_000);

  test("a root reached through a symbolic link (macOS's /var → /private/var)", async () => {
    const real = await project({ "index.html": html, "main.js": "document.title = 'x';", "public/graft.json": JSON.stringify(manifest) });
    link = real + "-link";
    await symlink(real, link, "dir");
    await build({ root: link, configFile: false, logLevel: "silent", plugins: [graft()] });
    const r = await checkPackage(new Uint8Array(await readFile(join(real, "dev.graft.test.vite-0.3.0.graft"))));
    expect(r.ok).toBe(true);
    if (r.ok) expect(Object.keys(r.index.files)).toEqual(expect.arrayContaining(["/index.html", "/graft.json"]));
  }, 30_000);

  test("an invalid manifest fails the build", async () => {
    const root = await project({ "index.html": html, "main.js": "", "public/graft.json": JSON.stringify({ graft: 1, id: "Bad", version: "x" }) });
    await expect(build({ root, configFile: false, logLevel: "silent", plugins: [graft()] })).rejects.toThrow(/graft\.json/);
  }, 30_000);

  test("app ids from package names", () => {
    expect(appIdFromPackageName("@acme/crm-app")).toBe("acme.crm-app");
    expect(appIdFromPackageName("My_App")).toBe("my-app");
    expect(appIdFromPackageName("x")).toBe("app.x");
  });
});

describe("dev", () => {
  test("serves the simulated host, the SDK and env.json", async () => {
    const root = await project({
      "index.html": html,
      "main.js": "",
      "public/graft.json": JSON.stringify(manifest),
      "graft.dev.js": "export default { methods: { 'demo.ping': () => 'pong' } };",
    });
    server = await createServer({ root, configFile: false, logLevel: "silent", server: { port: 0, host: "127.0.0.1" }, plugins: [graft()] });
    await server.listen();
    const base = server.resolvedUrls!.local[0]!;
    const get = async (p: string) => {
      const res = await fetch(new URL(p, base));
      return { status: res.status, type: res.headers.get("content-type") ?? "", text: await res.text() };
    };
    const env = await get("/__graft/env.json");
    expect(JSON.parse(env.text)).toMatchObject({ appId: "dev.graft.test.vite", hostOrigins: [new URL(base).origin] });
    const page = await get("/__graft/dev");
    expect(page.type).toContain("text/html");
    expect(page.text).toContain("/__graft/dev-host.js");
    const hostModule = await get("/__graft/dev-host.js");
    expect(hostModule.status).toBe(200);
    expect(hostModule.text).toContain("startDevHost");
    expect(hostModule.text).toContain("graft.dev.js");
    const client = /from\s+"([^"]*client\.(?:ts|js))"/.exec(hostModule.text)?.[1];
    expect(client).toBeDefined();
    const clientModule = await get(client!);
    expect(clientModule.status).toBe(200);
    expect(clientModule.text).toContain("createRouter");
    const sdk = await get("/__graft/sdk/app.js");
    expect(sdk.status).toBe(200);
    expect(sdk.text).toContain("export");
  }, 30_000);
});
