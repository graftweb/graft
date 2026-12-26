// Lab server: the mock host on localhost:5100, every app on its own 127.0.0.1 port (a different site).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
const root = path.dirname(new URL(import.meta.url).pathname);
const apps = JSON.parse(fs.readFileSync(path.join(root, "apps.json"), "utf8"));
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".txt": "text/plain" };
const ports = Object.fromEntries(Object.entries(apps).map(([k, v]) => [k, v.port]));
const send = (res, file, code = 200) => {
  res.writeHead(code, { "content-type": types[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" });
  fs.createReadStream(file).pipe(res);
};
const hostHtml = () => fs.readFileSync(path.join(root, "shim/host.html"), "utf8").replace("<title>", '<meta name="rb-ports" content=\'' + JSON.stringify(ports) + "' />\n<title>");
const only = process.env.ONLY ? process.env.ONLY.split(",") : null;
if (!only) http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname.startsWith("/h/")) {
    res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    return res.end(hostHtml());
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end("<!doctype html><p id=elsewhere>elsewhere</p>");
}).listen(5100, "localhost");
for (const [name, a] of Object.entries(apps)) {
  if (only && !only.includes(name)) continue;
  const dir = path.resolve(root, a.dir);
  http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/rb-app.js") return send(res, path.join(root, "shim/rb-app.js"));
    let p = path.join(dir, decodeURIComponent(u.pathname));
    if (!p.startsWith(dir)) return res.writeHead(403).end();
    const tryFiles = [p, p + ".html", path.join(p, "index.html")];
    for (const f of tryFiles) if (fs.existsSync(f) && fs.statSync(f).isFile()) return send(res, f);
    // SPA fallback (the Graft service worker does the same from the manifest routes)
    const fb = path.join(dir, a.fallback || "index.html");
    if (fs.existsSync(fb)) return send(res, fb);
    res.writeHead(404).end("not found");
  }).listen(a.port, "127.0.0.1");
}
console.log("lab up", ports);
