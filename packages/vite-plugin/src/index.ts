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
import { injectScripts, isDocumentType, makeNonce, scriptsAllowed, withNonce, type InjectOptions } from "@graftweb/runtime/node";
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
  | { path: string; scope?: string; search?: "app" | "host"; hash?: "app" | "host"; hostParams?: string[]; paramPrefix?: string; trailingSlash?: "never" | "always"; fallback?: "mirror" | "refuse"; title?: boolean }
  | { param: string; scope?: string; hash?: "app" | "host"; fallback?: "mirror" | "refuse"; title?: boolean };

const DEV_PATH = "/__graft/dev";

/** The simulated host's bind options: a path binding lives below /__graft/dev. */
function devBind(bind: string | DevBindOptions | undefined): DevBindOptions | undefined {
  if (bind === undefined) return undefined;
  const o: DevBindOptions = typeof bind === "string" ? { path: bind } : { ...bind };
  if ("path" in o) {
    const p = o.path.replace(/\/+$/, "");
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
  const inject = { history: m.routing.bindable ? (m.routes.mode === "static" ? "mpa" : "spa") : undefined, early: m.diagnostics.early } as const;
  return { frame: { sandbox: sandboxFor(grant), allow: allowFor(grant), csp: embeddedCsp(grant) }, csp: (hosts) => buildCsp(grant, hosts), inject };
}

/** The runtime's scripts the dev server serves to the app, from @graftweb/runtime's built site. */
const RUNTIME_SCRIPTS = new Set(["/__graft/history.js", "/__graft/early.js"]);
/**
 * One nonce for the dev server's run: where the app's CSP refuses same-origin scripts, the service worker gives each
 * document a nonce of its own; here the CSP header and the transformed HTML are written apart.
 */
const DEV_NONCE = makeNonce();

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
      let csp = isDocumentType(type) && policy ? policy.csp([hostOrigin]) : "frame-ancestors " + hostOrigin;
      if (/^text\/html\b/i.test(type) && policy && (policy.inject.history || policy.inject.early) && !scriptsAllowed(csp)) csp = withNonce(csp, DEV_NONCE) ?? csp;
      this.setHeader("Content-Security-Policy", csp);
    }
    return (writeHead as (...a: unknown[]) => ServerResponse).call(this, status, ...rest);
  } as typeof res.writeHead;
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

export default function graft(options: GraftPluginOptions = {}): Plugin {
  let config: ResolvedConfig;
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

  return {
    name: "graft",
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
      resolved = resolveManifest(c.root, c.publicDir || false, options.manifest);
      policy = appPolicy(resolved.manifest);
      const warnings = resolved.issues.filter((i) => i.severity === "warning");
      if (warnings.length) c.logger.warn(formatIssues(warnings));
      if (c.base !== "/" && c.base !== "./" && c.base !== "") {
        c.logger.warn(`[graft] base is "${c.base}": a Graft app is served at the root of its origin; use base "/" or "./".`);
      }
    },
    transformIndexHtml: {
      order: "post",
      handler(html) {
        if (config.command !== "serve" || !policy) return undefined;
        return injectScripts(html, policy.csp([]), policy.inject, () => DEV_NONCE)?.html;
      },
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
    configureServer(server) {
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
    async closeBundle() {
      if (config.command !== "build" || config.build.ssr) return;
      const outDir = resolve(config.root, config.build.outDir);
      await writeFile(join(outDir, "graft.json"), JSON.stringify(resolved.manifest, null, 2) + "\n");
      if (options.out === false) return;
      const r = await packDirectory(outDir);
      if (!r.ok) {
        this.error("the built app is not a valid Graft package:\n" + formatIssues(r.issues));
        return;
      }
      if (r.issues.length) config.logger.warn(formatIssues(r.issues));
      const file = options.out ? resolve(config.root, options.out) : join(dirname(outDir), `${r.index.appId}-${r.index.version}.graft`);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, r.bytes);
      config.logger.info(`[graft] ${basename(file)}: ${r.index.appId}@${r.index.version}, ${Object.keys(r.index.files).length} files, ${r.bytes.length} bytes`);
    },
  };
}
