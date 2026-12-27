// The binding core's end-to-end harness: the real host SDK on http://localhost:<port> and the real runtime origin on
// http://<key>.localhost:<port>. Every page under /c/ is the host page (host.ts): it reads its mounts from the host
// origin's localStorage ("core-options"), installs the probe apps it names and mounts them, bound or not.
//
//   node core/server.mjs            PORT, default 5400. Needs npm run build (the runtime's site and the host's dist).
//
// The probe apps (apps/): "probe", a single-page app the tests drive (history calls, user input); "mpa", a multi-page
// site of three pages. A package is asked for with ?v=<version> (shown by the app) and ?sdk=1 (every HTML file connects
// through the runtime's App SDK and calls ready(); without it the app has no SDK). An app id ending in ".old" is served
// as by a runtime older than route binding: its origin has no /__graft/history.js.
import { build } from "esbuild";
import { createServer } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRuntimeHandler } from "../../../runtime/dist/node.js";
import { originKey } from "../../../host/dist/runtime/provider.js";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const port = Number(process.env.PORT ?? 5400);
const hostOrigin = "http://localhost:" + port;
const runtime = createRuntimeHandler({ site: here("../../../runtime/dist/site/"), hosts: [hostOrigin] });

const src = (p) => here("../../../" + p);
let bundle = null;
const hostBundle = () =>
  (bundle ??= build({
    entryPoints: [here("./host.ts")], bundle: true, format: "esm", target: "es2022", write: false, sourcemap: "inline", splitting: false,
    alias: {
      "@graftweb/protocol/manifest": src("protocol/src/manifest/validate.ts"),
      "@graftweb/protocol/standard-schema": src("protocol/src/standard-schema.ts"),
      "@graftweb/protocol": src("protocol/src/index.ts"),
    },
  }).then((r) => r.outputFiles[0].contents));

const APPS = {
  probe: { dir: "apps/probe", routes: { mode: "spa", fallback: "/index.html" } },
  mpa: { dir: "apps/mpa", routes: { mode: "static", cleanUrls: true } },
};

/** Origin keys of the apps served as by an old runtime. */
const oldKeys = new Set();

function manifestOf(name, id, version) {
  return { graft: 1, id, version, name: "core " + name, routing: { bindable: true }, routes: APPS[name].routes };
}

const SDK = '<script type="module">import { connect } from "/__graft/sdk/app.js"; (await connect()).ready();</script>';

async function hostRoutes(req, res, url) {
  const p = url.pathname;
  const send = (type, body, code = 200) => {
    res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
    res.end(body);
  };
  if (p.startsWith("/c/") || p === "/c") {
    return send("text/html; charset=utf-8", '<!doctype html><meta charset="utf-8"><title>core host</title><style>body{margin:0;font:14px system-ui}iframe{border:0;width:100%;height:300px}</style><button id="host-input">host</button><div id="slots"></div><script type="module" src="/core/host.js"></script>');
  }
  if (p === "/core/host.js") return send("text/javascript; charset=utf-8", await hostBundle());
  const pkg = p.match(/^\/core\/pkg\/([a-z]+)\/(.*)$/);
  if (pkg && APPS[pkg[1]]) {
    const name = pkg[1];
    const version = url.searchParams.get("v") ?? "1.0.0";
    const id = url.searchParams.get("id") ?? "com.e2e.core." + name;
    if (id.endsWith(".old")) oldKeys.add((await originKey(id)).toLowerCase());
    const dir = here("./" + APPS[name].dir + "/");
    const files = readdirSync(dir);
    if (!pkg[2]) return send("application/json", JSON.stringify({ manifest: manifestOf(name, id, version), files }));
    if (!files.includes(pkg[2])) return send("text/plain", "not found", 404);
    let body = readFileSync(dir + pkg[2], "utf8").replaceAll("%VERSION%", version);
    if (url.searchParams.get("sdk") === "1") body = body.replace("</body>", SDK + "</body>");
    return send("application/octet-stream", body);
  }
  return send("text/html", "<!doctype html><p id=elsewhere>elsewhere</p>");
}

createServer((req, res) => {
  const url = new URL(req.url, "http://" + req.headers.host);
  const h = url.hostname;
  let go = null;
  if (h === "localhost") go = () => hostRoutes(req, res, url);
  else if (h.endsWith(".localhost")) {
    const key = h.slice(0, -".localhost".length);
    go = oldKeys.has(key) && url.pathname === "/__graft/history.js" ? () => res.writeHead(404).end() : () => runtime(req, res);
  }
  if (!go) return void res.writeHead(421).end();
  Promise.resolve(go()).catch((e) => res.writeHead(500).end(String(e?.stack ?? e)));
}).listen(port, () => console.log("binding core harness on " + hostOrigin));
