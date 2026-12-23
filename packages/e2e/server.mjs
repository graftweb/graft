// Serves the host test page on http://localhost:<port> and the runtime origin on http://<key>.localhost:<port>.
// Browsers resolve *.localhost to the loopback address and treat it as a secure context, so service workers work,
// and every <key>.localhost is a site of its own (docs/design/01 §9.3).
import { build } from "esbuild";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const port = Number(process.env.PORT ?? 4400);
const site = here("../runtime/dist/site/");
const hostOrigin = "http://localhost:" + port;

const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json" };

async function hostBundle(entry) {
  const r = await build({
    entryPoints: [here(entry)], bundle: true, format: "esm", target: "es2022", write: false, sourcemap: "inline",
    alias: { "@graftweb/protocol": here("../protocol/src/index.ts") },
  });
  return r.outputFiles[0].contents;
}
// "/": the loader against the router alone; "/full": the whole host SDK (createHost).
const pages = { "/": hostBundle("./src/host-page.ts"), "/full": hostBundle("./src/full-host.ts") };

// The storage test page and its worker (tests/storage.spec.ts).
const storageAlias = {
  "@graftweb/protocol": here("../protocol/src/index.ts"),
  "@graftweb/app/storage": here("../app/src/storage/index.ts"),
};
async function storageBundle(entry) {
  const r = await build({ entryPoints: [here(entry)], bundle: true, format: "esm", target: "es2022", write: false, sourcemap: "inline", alias: storageAlias });
  return r.outputFiles[0].contents;
}
const storageBundles = { "/storage.js": storageBundle("./src/storage-page.ts"), "/storage-worker.js": storageBundle("./src/storage-worker.ts") };

// The benchmark pages (bench/bench.spec.ts): a real createHost, and the app it installs.
const benchAlias = {
  ...storageAlias,
  "@graftweb/sqlite": here("../sqlite/src/index.ts"),
  "@graftweb/host": here("../host/src/index.ts"),
  "@graftweb/app": here("../app/src/index.ts"),
};
async function benchBundle(entry) {
  const r = await build({ entryPoints: [here(entry)], bundle: true, format: "esm", target: "es2022", write: false, alias: benchAlias });
  return r.outputFiles[0].contents;
}
let benchBundles = null;
const benchFiles = () =>
  (benchBundles ??= {
    "/bench.js": benchBundle("./bench/host.ts"),
    "/bench-app.js": benchBundle("./bench/app.ts"),
    "/sqlite-app.js": benchBundle("./bench/sqlite-app.ts"),
  });

const loaderHeaders = {
  "content-security-policy": "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors " + hostOrigin,
  "cross-origin-embedder-policy": "require-corp",
  "cache-control": "no-cache",
};
const common = {
  "cross-origin-resource-policy": "cross-origin",
  "origin-agent-cluster": "?1",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

async function runtime(_req, res, url) {
  const p = url.pathname;
  const file = async (rel, extra = {}) => {
    const body = await readFile(join(site, rel));
    res.writeHead(200, { ...common, "content-type": types[extname(rel)] ?? "application/octet-stream", ...extra });
    res.end(body);
  };
  if (p === "/__graft/runtime.json") {
    res.writeHead(200, { ...common, "content-type": "application/json", "cache-control": "no-cache" });
    res.end(JSON.stringify({ hosts: [hostOrigin] }));
    return;
  }
  if (p === "/__graft/sw.js") return file("__graft/sw.js", { "service-worker-allowed": "/", "cache-control": "no-cache" });
  if (p === "/__graft/early.js") return file("__graft/early.js", { "cache-control": "no-cache" });
  if (p === "/__graft/sdk/app.js") return file(p.slice(1), { "cache-control": "no-cache" });
  if (/^\/__graft\/sdk\/chunks\/[A-Za-z0-9_-]+\.js$/.test(p)) return file(p.slice(1), { "cache-control": "public, max-age=31536000, immutable" });
  if (/^\/__graft\/init-[0-9a-f]+\.js$/.test(p)) return file(p.slice(1), { "cache-control": "public, max-age=31536000, immutable" });
  return file("__graft/init.html", loaderHeaders);
}

const repo = here("../../");
async function repoFile(res, p) {
  const rel = decodeURIComponent(p).replace(/\/$/, "/index.html").slice(1);
  if (rel.split("/").includes("..")) { res.writeHead(400).end(); return; }
  let body;
  try { body = await readFile(join(repo, rel)); } catch { res.writeHead(404).end(); return; }
  if (rel === "examples/host/main.js") body = Buffer.from(body.toString("utf8").replace("localhost:8788", "localhost:" + port));
  res.writeHead(200, { "content-type": types[extname(rel)] ?? (extname(rel) === ".css" ? "text/css" : "application/octet-stream"), "cache-control": "no-store" });
  res.end(body);
}

async function host(_req, res, url) {
  const html = (title, src) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end('<!doctype html><meta charset="utf-8"><title>' + title + '</title><body><script type="module" src="' + src + '"></script></body>');
  };
  const js = async (body) => {
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    res.end(await body);
  };
  const p = url.pathname;
  if (p in pages) return html("Graft e2e host", p.replace(/\/$/, "") + "/page.js");
  const page = p.match(/^(.*)\/page\.js$/);
  if (page && (page[1] || "/") in pages) return js(pages[page[1] || "/"]);
  if (p === "/storage.html") return html("storage", "/storage.js");
  if (p === "/bench.html") return html("bench", "/bench.js");
  if (p === "/bench.js" || p === "/bench-app.js" || p === "/sqlite-app.js") return js(benchFiles()[p]);
  if (p === "/sqlite3.wasm") {
    res.writeHead(200, { "content-type": "application/wasm", "cache-control": "no-store" });
    res.end(await readFile(here("../../node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm")));
    return;
  }
  // The repository's examples and built packages, as examples/README.md serves them; the demo host's runtime
  // origin (http://{app}.localhost:8788) is pointed at this server.
  if (p.startsWith("/examples/") || /^\/packages\/[a-z]+\/dist\//.test(p)) return repoFile(res, p);
  if (p in storageBundles) return js(storageBundles[p]);
  res.writeHead(404).end();
}

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://" + req.headers.host);
  const h = url.hostname;
  const go = h === "localhost" ? host : h.endsWith(".localhost") ? runtime : null;
  if (!go) { res.writeHead(421).end(); return; }
  go(req, res, url).catch((e) => { res.writeHead(500).end(String(e?.stack ?? e)); });
});

// runtime.json must list the host origin: write it next to the built site (the build writes "*").
const rt = join(site, "__graft/runtime.json");
await stat(rt);
const { writeFile } = await import("node:fs/promises");
await writeFile(rt, JSON.stringify({ hosts: [hostOrigin] }) + "\n");
server.listen(port, () => console.log("graft e2e server on " + hostOrigin));
