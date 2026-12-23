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

async function hostBundle() {
  const r = await build({
    entryPoints: [here("./src/host-page.ts")], bundle: true, format: "esm", target: "es2022", write: false, sourcemap: "inline",
    alias: { "@graft/protocol": here("../protocol/src/index.ts") },
  });
  return r.outputFiles[0].contents;
}
let bundle = hostBundle();

// The storage test page and its worker (tests/storage.spec.ts).
const storageAlias = {
  "@graft/protocol": here("../protocol/src/index.ts"),
  "@graft/app/storage": here("../app/src/storage/index.ts"),
};
async function storageBundle(entry) {
  const r = await build({ entryPoints: [here(entry)], bundle: true, format: "esm", target: "es2022", write: false, sourcemap: "inline", alias: storageAlias });
  return r.outputFiles[0].contents;
}
const storageBundles = { "/storage.js": storageBundle("./src/storage-page.ts"), "/storage-worker.js": storageBundle("./src/storage-worker.ts") };

// The benchmark pages (bench/bench.spec.ts): a real createHost, and the app it installs.
const benchAlias = {
  ...storageAlias,
  "@graft/host": here("../host/src/index.ts"),
  "@graft/app": here("../app/src/index.ts"),
};
async function benchBundle(entry) {
  const r = await build({ entryPoints: [here(entry)], bundle: true, format: "esm", target: "es2022", write: false, alias: benchAlias });
  return r.outputFiles[0].contents;
}
let benchBundles = null;
const benchFiles = () => (benchBundles ??= { "/bench.js": benchBundle("./bench/host.ts"), "/bench-app.js": benchBundle("./bench/app.ts") });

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
  if (/^\/__graft\/init-[0-9a-f]+\.js$/.test(p)) return file(p.slice(1), { "cache-control": "public, max-age=31536000, immutable" });
  return file("__graft/init.html", loaderHeaders);
}

async function host(_req, res, url) {
  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end('<!doctype html><meta charset="utf-8"><title>Graft e2e host</title><body><script type="module" src="/host.js"></script></body>');
    return;
  }
  if (url.pathname === "/storage.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end('<!doctype html><meta charset="utf-8"><title>storage</title><body><script type="module" src="/storage.js"></script></body>');
    return;
  }
  if (url.pathname === "/bench.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end('<!doctype html><meta charset="utf-8"><title>bench</title><body><script type="module" src="/bench.js"></script></body>');
    return;
  }
  if (url.pathname === "/bench.js" || url.pathname === "/bench-app.js") {
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    res.end(await benchFiles()[url.pathname]);
    return;
  }
  if (url.pathname in storageBundles) {
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    res.end(await storageBundles[url.pathname]);
    return;
  }
  if (url.pathname === "/host.js") {
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    res.end(await bundle);
    return;
  }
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
