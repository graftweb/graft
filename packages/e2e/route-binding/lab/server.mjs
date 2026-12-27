// The lab harness's server: a mock host on http://localhost:<port> (lab/host.html under /h/<app>/...) and every test app
// on its own http://127.0.0.1:<port + 1 + i> (a different site), with the SPA fallback of apps.json. Every HTML
// response gets the prototype shim (lab/shim.js) as its first script, where the runtime's service worker puts its
// history shim; the test apps themselves carry no shim.
//
//   node lab/server.mjs              PORT (default 5100) and the ports after it
//   ONLY=rr7,vue node lab/server.mjs only some apps, no host
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const root = here("../");
const apps = JSON.parse(fs.readFileSync(path.join(root, "apps.json"), "utf8"));
const port = Number(process.env.PORT ?? 5100);
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".txt": "text/plain", ".woff2": "font/woff2", ".png": "image/png", ".ico": "image/x-icon" };
const ports = Object.fromEntries(Object.keys(apps).map((k, i) => [k, port + 1 + i]));
const shim = fs.readFileSync(here("./shim.js"));

const inject = (html, mpa) => {
  const tag = '<script src="/__graft/history.js"' + (mpa ? ' data-mode="mpa"' : "") + "></script>";
  const head = html.match(/<head[^>]*>/i);
  return head ? html.replace(head[0], head[0] + tag) : tag + html;
};
const send = (res, file, mpa) => {
  const type = types[path.extname(file)] || "application/octet-stream";
  res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
  if (type.startsWith("text/html")) return res.end(inject(fs.readFileSync(file, "utf8"), mpa));
  fs.createReadStream(file).pipe(res);
};
const hostHtml = () => fs.readFileSync(here("./host.html"), "utf8").replace("<title>", '<meta name="rb-ports" content=\'' + JSON.stringify(ports) + "' />\n<title>");

const only = process.env.ONLY ? process.env.ONLY.split(",") : null;
if (!only) http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname.startsWith("/h/")) {
    res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    return res.end(hostHtml());
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end("<!doctype html><p id=elsewhere>elsewhere</p>");
}).listen(port, "localhost");
for (const [name, a] of Object.entries(apps)) {
  if (only && !only.includes(name)) continue;
  const dir = path.join(root, a.dir);
  http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/__graft/history.js") {
      res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
      return res.end(shim);
    }
    const p = path.join(dir, decodeURIComponent(u.pathname));
    if (!p.startsWith(dir)) return res.writeHead(403).end();
    for (const f of [p, p + ".html", path.join(p, "index.html")]) if (fs.existsSync(f) && fs.statSync(f).isFile()) return send(res, f, a.mpa);
    // The SPA fallback (the runtime's service worker does the same from the manifest's routes).
    const fb = path.join(dir, a.fallback || "index.html");
    if (!a.mpa && fs.existsSync(fb)) return send(res, fb, a.mpa);
    res.writeHead(404).end("not found");
  }).listen(ports[name], "127.0.0.1");
}
console.log("route binding lab on http://localhost:" + port, ports);
