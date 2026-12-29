/**
 * The Graft plugin for Vite (docs/design/04 §SDK.7.4): graft.json, a simulated host
 * at /__graft/dev during development, and a .graft package after build.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { allowFor, sandboxFor } from "@graftweb/host";
import { buildCsp, embeddedCsp, requestedGrant } from "@graftweb/host/internal";
import { formatIssues } from "@graftweb/pack";
import { packDirectory } from "@graftweb/pack/node";
import { validateManifest } from "@graftweb/protocol/manifest";
import { injectScripts, isDocumentType, type InjectOptions } from "@graftweb/runtime/node";
import { searchForWorkspaceRoot, type Plugin, type ResolvedConfig } from "vite";
import { resolveManifest, type ResolvedAppManifest } from "./manifest.js";

export { appIdFromPackageName, resolveManifest } from "./manifest.js";
export type { ResolvedAppManifest } from "./manifest.js";
export { graftRuntime, type GraftRuntimeOptions } from "./runtime.js";

export interface GraftPluginOptions {
  /** Fields that override (or, without a graft.json, complete) the manifest. */
  manifest?: Record<string, unknown>;
  /** Where vite build writes the .graft: a path relative to the project root, or false. */
  out?: string | false;
  dev?: {
    /** Serve the simulated host at /__graft/dev (default true). */
    host?: boolean;
    /** The module with the simulated host's methods and context (default graft.dev.ts or graft.dev.js). */
    stubs?: string;
    /**
     * Where the simulated host runs the app. "subdomain" (default): on its own origin, http://{app}.localhost:<port>,
     * with the CSP, sandbox and headers a host gives it, as in production; when the dev host is opened by another
     * name than localhost (a LAN address), the app falls back to "same". "same": on the dev server's origin, as the
     * dev host page.
     */
    appOrigin?: "subdomain" | "same";
    /**
     * Bind the app's routes to the simulated host's URL (docs/design/07), as a host page would: a path such as "/app"
     * puts the simulated host at /__graft/dev/app/**, with the app's route after it; { param: "panel" } keeps it at
     * /__graft/dev and carries the route in ?panel=. The other bind options (hostParams, search, hash, scope, …) may
     * be given too. Needs routing.bindable in the manifest. The log shows every history message.
     */
    bind?: string | DevBindOptions;
  };
}

/** bind options of the simulated host, without the adapter (it uses historyAdapter()). */
export type DevBindOptions =
  | { path: string; scope?: string; search?: "app" | "host"; hash?: "app" | "host"; hostParams?: string[]; paramPrefix?: string; trailingSlash?: "never" | "always"; fallback?: "mirror" | "refuse"; hostNavigation?: "pop" | "reload"; title?: boolean }
  | { param: string; scope?: string; hash?: "app" | "host"; fallback?: "mirror" | "refuse"; hostNavigation?: "pop" | "reload"; title?: boolean };

const DEV_PATH = "/__graft/dev";

/** The simulated host's bind options: a path binding lives below /__graft/dev. */
function devBind(bind: string | DevBindOptions | undefined): DevBindOptions | undefined {
  if (bind === undefined) return undefined;
  const o: DevBindOptions = typeof bind === "string" ? { path: bind } : { ...bind };
  if ("path" in o) {
    let p = o.path;
    while (p.endsWith("/")) p = p.slice(0, -1);
    if (!p.startsWith("/") || p.startsWith("//")) throw new Error(`[graft] dev.bind: "${o.path}" must be a path such as "/app"`);
    o.path = DEV_PATH + p;
  }
  return o;
}

const DEV_HOST_URL = "/__graft/dev-host.js";
const SDK_URL = "/__graft/sdk/app.js";
const DEV_HOST_ID = "\0graft:dev-host";
const SDK_ID = "\0graft:sdk-app";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));

/** The frame attributes and document policy of the app, as a host that granted everything it asks for gives them. */
interface AppPolicy {
  frame: { sandbox: string; allow: string; csp: string };
  csp(hostOrigins: string[]): string;
  /** The runtime's scripts in the app's HTML documents, as the service worker inserts them. */
  inject: InjectOptions;
}

function appPolicy(manifest: Record<string, unknown>): AppPolicy | undefined {
  const v = validateManifest(manifest);
  if (!v.ok) return undefined;
  const m = v.manifest;
  const grant = requestedGrant(m);
  // The dev host's frame carries the csp attribute too.
  const inject = { context: true, history: m.routing.bindable ? (m.routes.mode === "static" ? "mpa" : "spa") : undefined, early: m.diagnostics.early, embedded: true } as const;
  return { frame: { sandbox: sandboxFor(grant), allow: allowFor(grant), csp: embeddedCsp(grant) }, csp: (hosts) => buildCsp(grant, hosts), inject };
}

/** The runtime's scripts the dev server serves to the app, from @graftweb/runtime's built site. */
const RUNTIME_SCRIPTS = new Set(["/__graft/context.js", "/__graft/history.js", "/__graft/early.js"]);


/** A request for the app's own origin, {app}.localhost: the dev host's origin is the same name without its first label. */
function devHostOf(req: IncomingMessage, https: boolean): string | undefined {
  const host = (req.headers.host ?? "").toLowerCase();
  const m = /^[a-z0-9-]+\.(localhost(?::\d+)?)$/.exec(host);
  return m ? `${https ? "https" : "http"}://${m[1]}` : undefined;
}

/** Graft's headers on everything the app's origin serves (docs/design/01 §5.4), the CSP once the type is known. */
function secure(res: ServerResponse, policy: AppPolicy | undefined, hostOrigin: string): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Origin-Agent-Cluster", "?1");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  const writeHead = res.writeHead;
  res.writeHead = function (this: ServerResponse, status: number, ...rest: unknown[]) {
    const headers = rest.find((x): x is OutgoingHttpHeaders => typeof x === "object" && x !== null && !Array.isArray(x));
    const given = headers && Object.entries(headers).find(([k]) => k.toLowerCase() === "content-type")?.[1];
    const type = String(given ?? this.getHeader("content-type") ?? "");
    // A 304 updates the stored response's headers: leave its CSP as the 200 gave it.
    if (status !== 304 && !this.hasHeader("content-security-policy")) {
      const csp = isDocumentType(type) && policy ? policy.csp([hostOrigin]) : "frame-ancestors " + hostOrigin;
      this.setHeader("Content-Security-Policy", csp);
    }
    return (writeHead as (...a: unknown[]) => ServerResponse).call(this, status, ...rest);
  } as typeof res.writeHead;
}

/** A header's value from writeHead's arguments (an object, or an array of pairs or of names and values), else as set. */
function headerOf(res: ServerResponse, args: unknown[], name: string): string {
  for (const a of args) {
    if (Array.isArray(a)) {
      const flat = a.flat() as unknown[];
      for (let i = 0; i + 1 < flat.length; i += 2) if (String(flat[i]).toLowerCase() === name) return String(flat[i + 1]);
    } else if (typeof a === "object" && a !== null) {
      const e = Object.entries(a).find(([k]) => k.toLowerCase() === name);
      if (e) return String(e[1]);
    }
  }
  return String(res.getHeader(name) ?? "");
}

function withoutHeader(args: unknown[], name: string): unknown[] {
  return args.map((a) => {
    if (Array.isArray(a)) {
      const pairs = Array.isArray(a[0]) ? (a as unknown[][]) : Array.from({ length: a.length >> 1 }, (_, i) => [a[2 * i], a[2 * i + 1]]);
      return pairs.filter(([k]) => String(k).toLowerCase() !== name);
    }
    if (typeof a === "object" && a !== null) return Object.fromEntries(Object.entries(a).filter(([k]) => k.toLowerCase() !== name));
    return a;
  });
}

/**
 * Rewrites the HTML documents the response carries, whoever writes them: Vite's index.html, or a framework's own
 * middleware that renders HTML without transformIndexHtml (React Router's framework mode), as the service worker
 * rewrites every document of an app. Other responses pass as they are.
 */
function rewriteDocuments(req: IncomingMessage, res: ServerResponse, rewrite: (html: string) => string | undefined): void {
  if (req.method !== "GET") return;
  const writeHead = res.writeHead as (...a: unknown[]) => ServerResponse;
  const write = res.write as (...a: unknown[]) => boolean;
  const end = res.end as (...a: unknown[]) => ServerResponse;
  // undefined: not known yet; null: not a document, passed through; otherwise the body so far.
  let chunks: Buffer[] | null | undefined;
  let head: unknown[] | undefined;
  // Node's own writeHead from end(), once the body is rewritten.
  let flushing = false;
  const decide = (args: unknown[]) => {
    if (chunks !== undefined) return;
    const status = typeof args[0] === "number" ? args[0] : res.statusCode;
    const html = /^text\/html\b/i.test(headerOf(res, args, "content-type")) && !headerOf(res, args, "content-encoding");
    chunks = status === 200 && html ? [] : null;
  };
  const collect = (chunk: unknown, encoding: unknown) => {
    if (chunk === undefined || chunk === null || typeof chunk === "function") return;
    chunks!.push(typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8") : Buffer.from(chunk as Uint8Array));
  };
  res.writeHead = function (this: ServerResponse, ...args: unknown[]) {
    if (flushing) return writeHead.apply(this, args);
    decide(args);
    if (chunks === null) return writeHead.apply(this, args);
    head = args;
    return this;
  } as typeof res.writeHead;
  res.write = function (this: ServerResponse, chunk: unknown, ...rest: unknown[]) {
    decide([]);
    if (chunks === null) return write.call(this, chunk, ...rest);
    collect(chunk, rest[0]);
    const cb = rest.find((x) => typeof x === "function") as (() => void) | undefined;
    if (cb) queueMicrotask(cb);
    return true;
  } as typeof res.write;
  res.end = function (this: ServerResponse, chunk?: unknown, ...rest: unknown[]) {
    decide([]);
    if (chunks === null) return end.call(this, chunk, ...rest);
    collect(chunk, rest[0]);
    const html = Buffer.concat(chunks!).toString("utf8");
    const out = rewrite(html);
    const body = out === undefined ? html : out;
    let args = head ?? [];
    if (out !== undefined) {
      // The body changed: its length and validator are the original's.
      args = withoutHeader(withoutHeader(args, "content-length"), "etag");
      this.removeHeader("content-length");
      this.removeHeader("etag");
    }
    flushing = true;
    if (head) writeHead.apply(this, args);
    const cb = rest.find((x) => typeof x === "function");
    return end.call(this, body, "utf8", ...(cb ? [cb] : []));
  } as typeof res.end;
}

function devHostPage(name: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${name.replace(/[<&]/g, "")} · Graft dev host</title>
<script type="module" src="${DEV_HOST_URL}"></script>
</head>
<body></body>
</html>
`;
}

/**
 * Vite 7's buildApp hook, as graft:pack uses it. Vite 5 and 6 type buildApp without order and handler, and Vite 8
 * types the builder fully: with the handler's parameter typed as AppBuilder, it compiles against each of them.
 */
interface BuildAppHook {
  buildApp?: { order: "pre" | "post"; handler(builder: AppBuilder): Promise<void> };
}

/** What graft:pack needs of Vite's ViteBuilder. */
interface AppBuilder {
  environments: Record<string, BuiltEnvironment>;
  build(environment: BuiltEnvironment): Promise<unknown>;
}

interface BuiltEnvironment {
  config: ResolvedConfig;
  /** Vite 7+: whether builder.build ran for it. */
  isBuilt?: boolean;
}

export default function graft(options: GraftPluginOptions = {}): Plugin[] {
  let config: ResolvedConfig;
  // vite build of the whole app (Vite's Environment API: build --app, or a framework's builder): the package is
  // made once every environment is built and the framework has written its documents (React Router writes
  // index.html in SPA mode then), not at the end of the client's bundle.
  let appBuild = false;
  let resolved: ResolvedAppManifest;
  let policy: AppPolicy | undefined;
  const devHost = options.dev?.host !== false;
  const bind = devBind(options.dev?.bind);

  const stubsFile = (root: string): string | undefined => {
    const names = options.dev?.stubs ? [options.dev.stubs] : ["graft.dev.ts", "graft.dev.js", "graft.dev.mjs"];
    for (const n of names) {
      const p = isAbsolute(n) ? n : join(root, n);
      if (existsSync(p)) return p;
    }
    return undefined;
  };

  const pack = async (logger: ResolvedConfig["logger"], outDir: string, fail: (message: string) => never): Promise<void> => {
    await writeFile(join(outDir, "graft.json"), JSON.stringify(resolved.manifest, null, 2) + "\n");
    if (options.out === false) return;
    const r = await packDirectory(outDir);
    if (!r.ok) return fail("the built app is not a valid Graft package:\n" + formatIssues(r.issues));
    if (r.issues.length) logger.warn(formatIssues(r.issues));
    const file = options.out ? resolve(config.root, options.out) : join(dirname(outDir), `${r.index.appId}-${r.index.version}.graft`);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, r.bytes);
    logger.info(`[graft] ${basename(file)}: ${r.index.appId}@${r.index.version}, ${Object.keys(r.index.files).length} files, ${r.bytes.length} bytes`);
  };

  const main: Plugin & BuildAppHook = {
    name: "graft",
    // One instance for every environment of an app build: it knows that the app build packs.
    sharedDuringBuild: true,
    buildApp: {
      order: "pre",
      async handler() {
        appBuild = true;
      },
    },
    config(user) {
      // Vite resolves modules to their real paths but keeps root as given: under a symlinked root
      // (macOS's /var → /private/var) index.html would be written outside outDir. Use the real path.
      const given = resolve(user.root ?? process.cwd());
      const root = existsSync(given) ? realpathSync(given) : given;
      // The dev host and the SDK are served from this plugin's dependencies, maybe outside the workspace.
      const pkgDir = (name: string) => dirname(dirname(require.resolve(name)));
      return { root, server: { fs: { allow: [searchForWorkspaceRoot(root), dirname(here), pkgDir("@graftweb/app"), pkgDir("@graftweb/host"), pkgDir("@graftweb/protocol")] } } };
    },
    configResolved(c) {
      config = c;
      // Hooks of one order run in the order of the plugins: a framework's that come after ours write too late.
      const plugins = c.plugins as readonly (Plugin & BuildAppHook)[];
      const late = plugins.slice(plugins.indexOf(packAfterApp) + 1).filter((p) => p.enforce === "post" && p.buildApp?.order === "post");
      if (c.command === "build" && plugins.includes(packAfterApp) && late.length) {
        c.logger.warn(`[graft] list graft() after the framework's plugins in vite.config: ${late.map((p) => p.name).join(", ")} finish the build after graft() would pack it.`);
      }
      resolved = resolveManifest(c.root, c.publicDir || false, options.manifest);
      policy = appPolicy(resolved.manifest);
      const warnings = resolved.issues.filter((i) => i.severity === "warning");
      if (warnings.length) c.logger.warn(formatIssues(warnings));
      if (c.base !== "/" && c.base !== "./" && c.base !== "") {
        c.logger.warn(`[graft] base is "${c.base}": a Graft app is served at the root of its origin; use base "/" or "./".`);
      }
    },
    buildStart() {
      if (!resolved.ok) this.error("graft.json is not valid:\n" + formatIssues(resolved.issues.filter((i) => i.severity === "error")));
    },
    resolveId(id) {
      if (config.command !== "serve") return null;
      if (id === DEV_HOST_URL && devHost) return DEV_HOST_ID;
      if (id === SDK_URL) return SDK_ID;
      return null;
    },
    load(id) {
      if (id === SDK_ID) return `export * from ${JSON.stringify(require.resolve("@graftweb/app"))};\n`;
      if (id === DEV_HOST_ID) {
        const stubs = stubsFile(config.root);
        // dist/dev-host/client.js once built; the source when run from the repository's tests.
        const built = join(here, "dev-host", "client.js");
        const client = existsSync(built) ? built : join(here, "dev-host", "client.ts");
        return [
          `import { startDevHost } from ${JSON.stringify(client)};`,
          stubs ? `import * as stubs from ${JSON.stringify(stubs)};` : "const stubs = {};",
          `await startDevHost({ ...${JSON.stringify({ manifest: resolved.manifest, appOrigin: options.dev?.appOrigin ?? "subdomain", frame: policy?.frame, ...(bind ? { bind } : {}) })}, stubs: stubs.default ?? stubs });`,
          "",
        ].join("\n");
      }
      return null;
    },
    configureServer: {
      // Before other plugins' middlewares, so that the documents they write are rewritten too.
      order: "pre",
      handler(server) {
        server.middlewares.use((req, res, next) => {
          const url = (req.url ?? "").split("?")[0];
          const https = !!server.config.server.https;
          const hostOrigin = devHostOf(req, https);
          if (hostOrigin) secure(res, policy, hostOrigin);
          if (url === "/__graft/env.json") {
            const origin = hostOrigin ?? `${https ? "https" : "http"}://${req.headers.host}`;
            res.setHeader("Content-Type", "application/json");
            res.setHeader("Cache-Control", "no-store");
            res.end(JSON.stringify({ hostOrigins: [origin], appId: resolved.manifest.id, version: resolved.manifest.version, contentHash: "dev", runtimeVersion: "dev", caps: ["history"] }));
            return;
          }
          if (url && RUNTIME_SCRIPTS.has(url)) {
            let body: Buffer;
            try {
              body = readFileSync(require.resolve("@graftweb/runtime/site" + url));
            } catch {
              res.statusCode = 404;
              res.end("@graftweb/runtime is not built");
              return;
            }
            res.setHeader("Content-Type", "text/javascript; charset=utf-8");
            res.setHeader("Cache-Control", "no-cache");
            res.end(body);
            return;
          }
          const bound = !!bind && "path" in bind && !!url && (url === bind.path || url.startsWith(bind.path + "/"));
          if (devHost && !hostOrigin && (url === DEV_PATH || url === DEV_PATH + "/" || bound)) {
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(devHostPage(String(resolved.manifest.name ?? resolved.manifest.id ?? "App")));
            return;
          }
          // The runtime's scripts at the start of the app's documents. The policy's own nonce where it needs one:
          // the frame enforces the policy, so no other nonce is added.
          const p = policy;
          if (p) rewriteDocuments(req, res, (html) => injectScripts(html, p.csp([]), p.inject, () => "")?.html);
          next();
        });
        if (devHost) {
          const print = server.printUrls.bind(server);
          server.printUrls = () => {
            print();
            const url = server.resolvedUrls?.local[0];
            if (url) config.logger.info(`  ➜  Graft dev host: ${new URL(bind && "path" in bind ? bind.path.slice(1) : "__graft/dev", url).href}`);
          };
        }
      },
    },
    async closeBundle() {
      if (config.command !== "build" || appBuild) return;
      // Vite 6+ builds each environment with its own options; Vite 5 has only the top-level build.
      const env = this.environment as typeof this.environment | undefined;
      const build = (env?.config ?? config).build;
      if (env?.config.consumer === "server" || build.ssr) return;
      await pack(config.logger, resolve(config.root, build.outDir), (m) => this.error(m));
    },
  };

  // After every other plugin's buildApp (a framework writes its documents in one of order "post").
  const packAfterApp: Plugin & BuildAppHook = {
    name: "graft:pack",
    enforce: "post",
    sharedDuringBuild: true,
    buildApp: {
      order: "post",
      async handler(builder: AppBuilder) {
        const client = builder.environments.client;
        if (!client) return;
        // A plain vite build (Vite 8): the default builder.buildApp builds nothing, and Vite builds every environment
        // only after all the buildApp hooks, when none is built. Build them as Vite would, first.
        const envs = Object.values(builder.environments);
        if (envs.every((e) => e.isBuilt === false)) for (const e of envs) await builder.build(e);
        await pack(config.logger, resolve(config.root, client.config.build.outDir), (m) => {
          throw new Error("[graft] " + m);
        });
      },
    },
  };

  return [main, packAfterApp];
}
