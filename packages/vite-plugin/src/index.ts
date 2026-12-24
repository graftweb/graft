/**
 * The Graft plugin for Vite (docs/design/04 §SDK.7.4): graft.json, a simulated host
 * at /__graft/dev during development, and a .graft package after build.
 */
import { existsSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatIssues } from "@graftweb/pack";
import { packDirectory } from "@graftweb/pack/node";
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
  };
}

const DEV_HOST_URL = "/__graft/dev-host.js";
const SDK_URL = "/__graft/sdk/app.js";
const DEV_HOST_ID = "\0graft:dev-host";
const SDK_ID = "\0graft:sdk-app";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));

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
  const devHost = options.dev?.host !== false;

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
          `await startDevHost({ manifest: ${JSON.stringify(resolved.manifest)}, stubs: stubs.default ?? stubs });`,
          "",
        ].join("\n");
      }
      return null;
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? "").split("?")[0];
        if (url === "/__graft/env.json") {
          const origin = `${server.config.server.https ? "https" : "http"}://${req.headers.host}`;
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Cache-Control", "no-store");
          res.end(JSON.stringify({ hostOrigins: [origin], appId: resolved.manifest.id, version: resolved.manifest.version, contentHash: "dev", runtimeVersion: "dev" }));
          return;
        }
        if (devHost && (url === "/__graft/dev" || url === "/__graft/dev/")) {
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
          if (url) config.logger.info(`  ➜  Graft dev host: ${new URL("__graft/dev", url).href}`);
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
