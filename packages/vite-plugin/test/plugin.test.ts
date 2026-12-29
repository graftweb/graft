import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { build, createBuilder, createServer, type Plugin, type ResolvedConfig, type ViteDevServer } from "vite";
import { checkPackage } from "@graftweb/pack";
import graft, { appIdFromPackageName, graftRuntime } from "../src/index.js";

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
  // The real path: on macOS the temporary directory is a symlink (/var → /private/var), and vite resolves it.
  dir = await realpath(await mkdtemp(join(tmpdir(), "graft-vite-")));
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

  test("the runtime's scripts stay out of the built documents", async () => {
    const root = await project({ "index.html": html, "main.js": "", "public/graft.json": JSON.stringify({ ...manifest, routing: { bindable: true } }) });
    await build({ root, configFile: false, logLevel: "silent", plugins: [graft({ out: false })] });
    expect(await readFile(join(root, "dist/index.html"), "utf8")).not.toContain("/__graft/");
  }, 30_000);

  test("an invalid manifest fails the build", async () => {
    const root = await project({ "index.html": html, "main.js": "", "public/graft.json": JSON.stringify({ graft: 1, id: "Bad", version: "x" }) });
    await expect(build({ root, configFile: false, logLevel: "silent", plugins: [graft()] })).rejects.toThrow(/graft\.json/);
  }, 30_000);

  test("an app build (Environment API): the client environment's output, not the top-level outDir", async () => {
    const root = await project({ "index.html": html, "main.js": "document.title = 'x';", "server.js": "export const s = 1;", "public/graft.json": JSON.stringify(manifest) });
    const builder = await createBuilder({
      root, configFile: false, logLevel: "silent",
      environments: {
        client: { build: { outDir: "build/client" } },
        ssr: { build: { outDir: "build/server", rollupOptions: { input: join(root, "server.js") } } },
      },
      builder: {},
      plugins: [graft()],
    });
    await builder.buildApp();
    expect(JSON.parse(await readFile(join(root, "build/client/graft.json"), "utf8")).id).toBe("dev.graft.test.vite");
    const r = await checkPackage(new Uint8Array(await readFile(join(root, "build/dev.graft.test.vite-0.3.0.graft"))));
    expect(r.ok).toBe(true);
    if (r.ok) expect(Object.keys(r.index.files)).toEqual(expect.arrayContaining(["/index.html", "/graft.json"]));
    if (r.ok) expect(Object.keys(r.index.files)).not.toContain("/server.js");
    await expect(readFile(join(root, "dist/graft.json"))).rejects.toThrow();
  }, 30_000);

  test("Vite 7+ with buildApp hooks: packs once the app is built, with what a framework wrote last", async () => {
    // A framework (React Router in SPA mode) writes index.html in a buildApp hook of order "post", after the bundles.
    const root = await project({ "public/graft.json": JSON.stringify(manifest), "build/client/assets/a.js": "", "build/client/index.html": html });
    const plugins = graft();
    const warnings: string[] = [];
    const framework = { name: "framework-spa", enforce: "post", buildApp: { order: "post", async handler() {} } } as Plugin;
    const configWith = (list: Plugin[]) =>
      ({ root, command: "build", publicDir: join(root, "public"), base: "/", build: { outDir: "dist" }, plugins: list, logger: { info() {}, warn: (m: string) => warnings.push(m) } }) as unknown as ResolvedConfig;
    const hook = <K extends keyof Plugin>(p: Plugin, k: K) => {
      const h = p[k] as unknown as { handler?: Function } | Function;
      return (typeof h === "function" ? h : h.handler!).bind({ environment: { config: { consumer: "client", build: { outDir: "build/client" } } }, error: (m: string) => { throw new Error(m); } });
    };
    const buildApp = (p: Plugin) => (p as { buildApp?: { order: string; handler: Function } }).buildApp;
    const [main, pack] = plugins as [Plugin, Plugin];
    // Listed before the framework's plugins, graft() would pack before the framework's last hook: a warning.
    hook(main, "configResolved")(configWith([main, pack, framework]));
    expect(warnings).toEqual([expect.stringContaining("list graft() after the framework's plugins in vite.config: framework-spa")]);
    warnings.length = 0;
    hook(main, "configResolved")(configWith([framework, main, pack]));
    expect(warnings).toEqual([]);
    expect(buildApp(main)?.order).toBe("pre");
    expect([pack.enforce, buildApp(pack)?.order]).toEqual(["post", "post"]);
    await buildApp(main)!.handler({});
    await hook(main, "closeBundle")();
    await expect(readFile(join(root, "build/client/graft.json"))).rejects.toThrow();
    await buildApp(pack)!.handler({ environments: { client: { config: { build: { outDir: "build/client" } } } } });
    const r = await checkPackage(new Uint8Array(await readFile(join(root, "build/dev.graft.test.vite-0.3.0.graft"))));
    expect(r.ok && Object.keys(r.index.files).sort()).toEqual(["/assets/a.js", "/graft.json", "/index.html"]);
  });

  test("Vite 7+ vite build without a framework's builder: the environments are built before the package", async () => {
    // Vite runs the buildApp hooks for a plain vite build too, and builds the environments after them when none is.
    const root = await project({ "public/graft.json": JSON.stringify(manifest) });
    const [main, pack] = graft() as [Plugin, Plugin];
    const config = { root, command: "build", publicDir: join(root, "public"), base: "/", build: { outDir: "dist" }, plugins: [main, pack], logger: { info() {}, warn() {} } };
    (main.configResolved as (c: ResolvedConfig) => void)(config as unknown as ResolvedConfig);
    const buildApp = (p: Plugin) => (p as unknown as { buildApp: { handler: Function } }).buildApp.handler;
    const built: string[] = [];
    const env = (name: string, outDir: string) => ({ isBuilt: false, config: { build: { outDir } }, name });
    const builder = {
      environments: { client: env("client", "dist") },
      async build(e: ReturnType<typeof env>) {
        built.push(e.name);
        await mkdir(join(root, e.config.build.outDir), { recursive: true });
        await writeFile(join(root, e.config.build.outDir, "index.html"), html);
        e.isBuilt = true;
      },
    };
    await buildApp(main)({});
    await buildApp(pack)(builder);
    expect(built).toEqual(["client"]);
    expect(JSON.parse(await readFile(join(root, "dist/graft.json"), "utf8")).id).toBe("dev.graft.test.vite");
    const r = await checkPackage(new Uint8Array(await readFile(join(root, "dev.graft.test.vite-0.3.0.graft"))));
    expect(r.ok && Object.keys(r.index.files).sort()).toEqual(["/graft.json", "/index.html"]);
    // Built already (by a framework's builder): not again.
    await buildApp(pack)(builder);
    expect(built).toEqual(["client"]);
  });

  test("app ids from package names", () => {
    expect(appIdFromPackageName("@acme/crm-app")).toBe("acme.crm-app");
    expect(appIdFromPackageName("My_App")).toBe("my-app");
    expect(appIdFromPackageName("x")).toBe("app.x");
  });
});

// fetch() does not let a request set its Host header.
const getAs = (base: string, path: string, host: string) =>
  new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((ok, fail) => {
    const u = new URL(base);
    request({ host: u.hostname, port: u.port, path, headers: { host } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (c) => (text += c)).on("end", () => ok({ status: res.statusCode!, headers: res.headers, text }));
    }).on("error", fail).end();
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

  test("the app's own origin, {app}.localhost: the dev host's origin, a host's headers and CSP", async () => {
    const root = await project({
      "index.html": html,
      "main.js": "export const x = 1;",
      "public/graft.json": JSON.stringify({ ...manifest, permissions: { browser: ["clipboard-write"], forms: true }, csp: { "connect-src": ["https://api.example.com"] } }),
    });
    server = await createServer({ root, configFile: false, logLevel: "silent", server: { port: 0, host: "127.0.0.1" }, plugins: [graft()] });
    await server.listen();
    const base = server.resolvedUrls!.local[0]!;
    const port = new URL(base).port;
    const app = "abc234.localhost:" + port;
    const devHost = "http://localhost:" + port;
    expect(JSON.parse((await getAs(base, "/__graft/env.json", app)).text).hostOrigins).toEqual([devHost]);
    const page = await getAs(base, "/", app);
    expect(page.text).toContain("<title>t</title>");
    const csp = String(page.headers["content-security-policy"]);
    expect(csp).toContain("frame-ancestors " + devHost);
    expect(csp).toContain("connect-src 'self' https://api.example.com");
    expect(csp).toContain("default-src 'self'");
    expect(page.headers).toMatchObject({ "x-content-type-options": "nosniff", "origin-agent-cluster": "?1", "referrer-policy": "no-referrer", "cross-origin-resource-policy": "cross-origin" });
    const module = await getAs(base, "/main.js", app);
    expect([module.status, module.headers["content-security-policy"]]).toEqual([200, "frame-ancestors " + devHost]);
    expect((await getAs(base, "/__graft/dev", app)).text).not.toContain("/__graft/dev-host.js");
    // The dev host page itself is not an app document, and learns the frame's attributes.
    const hostPage = await getAs(base, "/__graft/dev", "localhost:" + port);
    expect(hostPage.headers["content-security-policy"]).toBeUndefined();
    const hostModule = await getAs(base, "/__graft/dev-host.js", "localhost:" + port);
    expect(hostModule.text).toContain('"appOrigin":"subdomain"');
    expect(hostModule.text).toContain("allow-forms");
    expect(hostModule.text).toContain("clipboard-write");
  }, 30_000);

  test("a bindable app's documents start with the history shim, as the service worker inserts it", async () => {
    const pages = { "index.html": '<!doctype html><html><head><title>t</title></head><body><script type="module" src="/main.js"></script></body></html>', "main.js": "" };
    const serve = async (m: Record<string, unknown>) => {
      await server?.close();
      const root = await project({ ...pages, "public/graft.json": JSON.stringify({ ...manifest, ...m }) });
      server = await createServer({ root, configFile: false, logLevel: "silent", server: { port: 0, host: "127.0.0.1" }, plugins: [graft()] });
      await server.listen();
      const base = server.resolvedUrls!.local[0]!;
      return { base, app: "abc234.localhost:" + new URL(base).port };
    };
    let { base, app } = await serve({ routing: { bindable: true }, diagnostics: { early: true } });
    let page = await getAs(base, "/", app);
    expect(page.text).toContain('<head><script src="/__graft/context.js"></script><script src="/__graft/history.js"></script><script src="/__graft/early.js"></script>');
    const ctxScript = await getAs(base, "/__graft/context.js", app);
    expect([ctxScript.status, ctxScript.headers["content-type"]]).toEqual([200, "text/javascript; charset=utf-8"]);
    const shim = await getAs(base, "/__graft/history.js", app);
    expect([shim.status, shim.headers["content-type"]]).toEqual([200, "text/javascript; charset=utf-8"]);
    expect(JSON.parse((await getAs(base, "/__graft/env.json", app)).text).caps).toEqual(["history"]);

    ({ base, app } = await serve({ routing: { bindable: true }, routes: { mode: "static" } }));
    expect((await getAs(base, "/", app)).text).toContain('<script src="/__graft/history.js" data-mode="mpa"></script>');

    // A policy without 'self' for scripts: the policy's own nonce; without one, nothing (the frame enforces the policy).
    ({ base, app } = await serve({ routing: { bindable: true }, csp: { "script-src": ["'strict-dynamic'", "'nonce-dev1'"] } }));
    page = await getAs(base, "/", app);
    expect(page.text).toContain('<head><script src="/__graft/context.js" nonce="dev1"></script><script src="/__graft/history.js" nonce="dev1"></script>');
    expect(String(page.headers["content-security-policy"]).match(/'nonce-[^']+'/g)).toEqual(["'nonce-dev1'"]);
    ({ base, app } = await serve({ routing: { bindable: true }, csp: { "script-src": ["'strict-dynamic'"] } }));
    expect((await getAs(base, "/", app)).text).not.toContain("/__graft/history.js");

    ({ base, app } = await serve({}));
    page = await getAs(base, "/", app);
    expect(page.text).not.toContain("/__graft/history.js");
    expect(page.text).toContain('<head><script src="/__graft/context.js"></script>');
  }, 60_000);
});

describe("dev: documents a framework renders", () => {
  test("HTML from another middleware (no transformIndexHtml) gets the runtime's scripts; other responses do not", async () => {
    // As React Router's framework mode: its own middleware renders the document, streamed with writeHead and write.
    const framework: Plugin = {
      name: "framework",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/rendered") {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": "999" });
            res.write("<!doctype html><html><head>");
            res.end("<title>fw</title></head><body>é</body></html>");
            return;
          }
          if (req.url === "/data") {
            res.writeHead(200, ["content-type", "application/json"]);
            res.end('{"html":"<head>"}');
            return;
          }
          next();
        });
      },
    };
    const root = await project({ "index.html": html, "main.js": "", "public/graft.json": JSON.stringify({ ...manifest, routing: { bindable: true } }) });
    server = await createServer({ root, configFile: false, logLevel: "silent", server: { port: 0, host: "127.0.0.1" }, plugins: [framework, graft()] });
    await server.listen();
    const base = server.resolvedUrls!.local[0]!;
    const app = "abc234.localhost:" + new URL(base).port;
    const page = await getAs(base, "/rendered", app);
    expect(page.status).toBe(200);
    expect(page.text).toBe('<!doctype html><html><head><script src="/__graft/context.js"></script><script src="/__graft/history.js"></script><title>fw</title></head><body>é</body></html>');
    expect(page.headers["content-length"]).toBeUndefined();
    expect(String(page.headers["content-security-policy"])).toContain("default-src 'self'");
    expect((await getAs(base, "/data", app)).text).toBe('{"html":"<head>"}');
    // Vite's own index.html: the scripts once.
    expect((await getAs(base, "/", app)).text.match(/__graft\/history\.js/g)).toHaveLength(1);
  }, 30_000);
});

describe("graftRuntime (a host's dev server)", () => {
  const get = getAs;

  test("*.localhost is the runtime origin; other names are the host's, which learns the origin", async () => {
    const root = await project({
      "index.html": '<!doctype html><title>host</title><script type="module" src="/main.js"></script>',
      "main.js": 'import { runtimeOrigin } from "virtual:graft/runtime"; console.log(runtimeOrigin);',
      "site/__graft/init.html": "<!doctype html>loader",
      "site/__graft/sw.js": "// sw",
    });
    server = await createServer({
      root, configFile: false, logLevel: "silent", server: { port: 0, host: "127.0.0.1" },
      plugins: [graftRuntime({ site: join(root, "site"), hosts: ["http://localhost:5173"] })],
    });
    await server.listen();
    const base = server.resolvedUrls!.local[0]!;
    const port = new URL(base).port;
    const loader = await get(base, "/orders/1", "k.localhost:" + port);
    expect([loader.status, loader.text, loader.headers["cross-origin-embedder-policy"]]).toEqual([200, "<!doctype html>loader", "require-corp"]);
    expect(loader.headers["content-security-policy"]).toContain("frame-ancestors http://localhost:5173");
    const sw = await get(base, "/__graft/sw.js", "k.localhost:" + port);
    expect([sw.status, sw.headers["service-worker-allowed"]]).toEqual([200, "/"]);
    expect(JSON.parse((await get(base, "/__graft/runtime.json", "k.localhost:" + port)).text)).toEqual({ hosts: ["http://localhost:5173"] });
    expect((await get(base, "/__graft/missing.js", "k.localhost:" + port)).status).toBe(404);
    const page = await get(base, "/", "localhost:" + port);
    expect(page.text).toContain("<title>host</title>");
    expect(page.text).toContain("/@vite/client");
    const virtual = await get(base, "/@id/__x00__graft:runtime", "localhost:" + port);
    expect(virtual.text).toContain('"//{app}.localhost"');
  }, 30_000);

  test("after build, virtual:graft/runtime is undefined", async () => {
    const root = await project({
      "index.html": '<!doctype html><title>host</title><script type="module" src="/main.js"></script>',
      "main.js": 'import { runtimeOrigin } from "virtual:graft/runtime"; window.origin_ = runtimeOrigin ?? "default";',
    });
    await build({ root, configFile: false, logLevel: "silent", build: { minify: false }, plugins: [graftRuntime()] });
    const { readdir } = await import("node:fs/promises");
    const js = (await readdir(join(root, "dist/assets"))).find((f) => f.endsWith(".js"))!;
    const out = await readFile(join(root, "dist/assets", js), "utf8");
    expect(out).not.toContain("{app}.localhost");
    expect(out).toContain('"default"');
  }, 30_000);
});

describe("dev bind", () => {
  test("dev.bind puts the simulated host below /__graft/dev/<path> and hands the options to it", async () => {
    const root = await project({ "index.html": html, "main.js": "", "public/graft.json": JSON.stringify({ ...manifest, routing: { bindable: true } }) });
    server = await createServer({ root, configFile: false, logLevel: "silent", server: { port: 0, host: "127.0.0.1" }, plugins: [graft({ dev: { bind: { path: "/app/", hostParams: ["lang"] } } })] });
    await server.listen();
    const base = server.resolvedUrls!.local[0]!;
    const get = async (p: string) => {
      const res = await fetch(new URL(p, base));
      return { status: res.status, type: res.headers.get("content-type") ?? "", text: await res.text() };
    };
    for (const p of ["/__graft/dev", "/__graft/dev/app", "/__graft/dev/app/orders/42?lang=zh"]) {
      const page = await get(p);
      expect(page.type, p).toContain("text/html");
      expect(page.text, p).toContain("/__graft/dev-host.js");
    }
    expect((await get("/__graft/dev/apple")).text).not.toContain("/__graft/dev-host.js");
    const hostModule = await get("/__graft/dev-host.js");
    expect(hostModule.text).toContain('"bind":{"path":"/__graft/dev/app","hostParams":["lang"]}');
    const client = /from\s+"([^"]*client\.(?:ts|js))"/.exec(hostModule.text)?.[1];
    expect((await get(client!)).text).toContain("createBindingController");
  }, 30_000);

  test("a bind path that is not a path is an error", () => {
    expect(() => graft({ dev: { bind: "app" } })).toThrow(/must be a path/);
  });
});

