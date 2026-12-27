// The bound apps' side of the host adapter pages: the real runtime origin on http://<key>.localhost:<port> (its
// service worker injects the history shim into the apps' documents), and the test app's package for the pages to
// install, on http://localhost:<port>/rb/pkg/<name>/ (CORS: the pages are on other origins).
//
//   node graft.mjs            PORT, default 5110. Needs npm run build (the runtime's site).
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRuntimeHandler } from "../../../runtime/dist/node.js";
import { HOST_ORIGINS } from "./targets.mjs";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const port = Number(process.env.PORT ?? 5110);
const runtime = createRuntimeHandler({ site: here("../../../runtime/dist/site/"), hosts: HOST_ORIGINS });

/** Two installs of the same test app: one bound to a host path, one to a query parameter. */
const APPS = { products: "com.e2e.ha.products", panel: "com.e2e.ha.panel" };
const FILES = ["index.html", "app.js"];
const manifestOf = (name) => ({ graft: 1, id: APPS[name], version: "1.0.0", name: "host adapters " + name, routing: { bindable: true }, routes: { mode: "spa", fallback: "/index.html" } });

function packages(req, res, url) {
  const send = (type, body, code = 200) => {
    res.writeHead(code, { "content-type": type, "cache-control": "no-store", "access-control-allow-origin": "*" });
    res.end(body);
  };
  const m = url.pathname.match(/^\/rb\/pkg\/([a-z]+)\/(.*)$/);
  if (!m || !APPS[m[1]]) return send("text/plain", "not found", 404);
  if (m[2] === "") return send("application/json", JSON.stringify({ manifest: manifestOf(m[1]), files: FILES }));
  if (!FILES.includes(m[2])) return send("text/plain", "not found", 404);
  return send("application/octet-stream", readFileSync(here("./app/" + m[2])));
}

createServer((req, res) => {
  const url = new URL(req.url, "http://" + req.headers.host);
  const h = url.hostname;
  const go = h === "localhost" ? () => packages(req, res, url) : h.endsWith(".localhost") ? () => runtime(req, res) : null;
  if (!go) return void res.writeHead(421).end();
  Promise.resolve(go()).catch((e) => res.writeHead(500).end(String(e?.stack ?? e)));
}).listen(port, () => console.log("host adapters runtime on http://localhost:" + port));
