// The graft harness's server: the real host SDK on http://localhost:<port> and the real runtime origin on
// http://<key>.localhost:<port> (the handler of graft-runtime serve, as packages/e2e/server.mjs). A page under
// /h/<app>/... creates a host, installs the test app <app> of apps.json and mounts it bound to /h/<app>
// (host.ts); the runtime's service worker injects its history shim into the app's documents. Unless the package is
// asked for with ?sdk=0, every HTML file of it connects through the runtime's App SDK and calls ready() (an app must
// become ready, or the host restarts it). Under /f/... the feature page (features.ts) for features.spec.ts.
//
//   node graft/server.mjs            PORT, default 5300. Needs npm run build (the runtime's site).
import { build } from "esbuild";
import { createServer } from "node:http";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createRuntimeHandler } from "../../../runtime/dist/node.js";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const port = Number(process.env.PORT ?? 5300);
const hostOrigin = "http://localhost:" + port;
const apps = JSON.parse(readFileSync(here("../apps.json"), "utf8"));
const runtime = createRuntimeHandler({ site: here("../../../runtime/dist/site/"), hosts: [hostOrigin] });

const src = (p) => here("../../../" + p);
const bundles = {};
const hostBundle = (entry) =>
  (bundles[entry] ??= build({
    entryPoints: [here("./" + entry)], bundle: true, format: "esm", target: "es2022", write: false, sourcemap: "inline",
    alias: {
      "@graftweb/protocol/manifest": src("protocol/src/manifest/validate.ts"),
      "@graftweb/protocol/standard-schema": src("protocol/src/standard-schema.ts"),
      "@graftweb/protocol": src("protocol/src/index.ts"),
    },
  }).then((r) => r.outputFiles[0].contents));

// The probe app of the feature tests (graft/probe/): the bare History API.
const sources = { ...apps, probe: { dir: "graft/probe" } };

/** The manifest of a test app: bindable, with the routes its build needs. */
function manifestOf(name) {
  const a = sources[name];
  const routes = a.mpa ? { mode: "static", cleanUrls: true } : { mode: "spa", fallback: "/" + (a.fallback ?? "index.html"), cleanUrls: true, trailingSlash: "never" };
  // An app without index.html (SvelteKit's SPA build) starts from its fallback.
  const entry = a.fallback && !existsSync(here("../" + a.dir + "/index.html")) ? { entry: "/" + a.fallback } : {};
  return { graft: 1, id: "com.e2e.rb." + name, version: "1.0.0", name: "route binding " + name, ...entry, routing: { bindable: true }, routes };
}
const filesOf = (dir) => {
  const out = [];
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else out.push("/" + relative(dir, p).split("\\").join("/"));
    }
  };
  walk(dir);
  return out.filter((p) => p !== "/graft.json");
};

const SDK = '<script type="module">import { connect } from "/__graft/sdk/app.js"; (await connect()).ready();</script>';
const withSdk = (html) => (/<\/body>/i.test(html) ? html.replace(/<\/body>/i, SDK + "</body>") : html + SDK);

function hostRoutes(req, res, url) {
  const p = url.pathname;
  const send = (type, body, code = 200) => {
    res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
    res.end(body);
  };
  if (p.startsWith("/h/")) return send("text/html; charset=utf-8", '<!doctype html><meta charset="utf-8"><title>rb host</title><style>body{margin:0;font:14px system-ui}iframe{border:0;width:100%;height:600px}</style><div id="slot"></div><script type="module" src="/rb/host.js"></script>');
  if (p.startsWith("/f/") || p === "/f") return send("text/html; charset=utf-8", '<!doctype html><meta charset="utf-8"><title>rb features</title><style>body{margin:0;font:14px system-ui}iframe{border:0;width:100%;height:300px}</style><script type="module" src="/rb/features.js"></script>');
  if (p === "/rb/host.js") return hostBundle("host.ts").then((b) => send("text/javascript; charset=utf-8", b));
  if (p === "/rb/features.js") return hostBundle("features.ts").then((b) => send("text/javascript; charset=utf-8", b));
  const pkg = p.match(/^\/rb\/pkg\/([^/]+)(\/.*)?$/);
  if (pkg && sources[pkg[1]]) {
    const dir = here("../" + sources[pkg[1]].dir);
    if (!existsSync(dir)) return send("text/plain", "not built: node build.mjs " + pkg[1], 404);
    if (!pkg[2] || pkg[2] === "/") return send("application/json", JSON.stringify({ manifest: manifestOf(pkg[1]), files: filesOf(dir) }));
    const f = join(dir, decodeURIComponent(pkg[2]));
    if (!f.startsWith(dir) || !existsSync(f)) return send("text/plain", "not found", 404);
    const body = readFileSync(f);
    if (url.searchParams.get("sdk") === "0" || !f.endsWith(".html")) return send("application/octet-stream", body);
    return send("application/octet-stream", withSdk(body.toString("utf8")));
  }
  return send("text/html", "<!doctype html><p id=elsewhere>elsewhere</p>");
}

createServer((req, res) => {
  const url = new URL(req.url, "http://" + req.headers.host);
  const h = url.hostname;
  const go = h === "localhost" ? () => hostRoutes(req, res, url) : h.endsWith(".localhost") ? () => runtime(req, res) : null;
  if (!go) return void res.writeHead(421).end();
  Promise.resolve(go()).catch((e) => res.writeHead(500).end(String(e?.stack ?? e)));
}).listen(port, () => console.log("route binding graft harness on " + hostOrigin));
