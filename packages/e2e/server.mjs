// Serves the host test page on http://localhost:<port> and the runtime origin on http://<key>.localhost:<port>.
// Browsers resolve *.localhost to the loopback address and treat it as a secure context, so service workers work,
// and every <key>.localhost is a site of its own (docs/design/01 §9.3).
import { build } from "esbuild";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createRuntimeHandler } from "../runtime/dist/node.js";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const port = Number(process.env.PORT ?? 4400);
const site = here("../runtime/dist/site/");
const hostOrigin = "http://localhost:" + port;

async function hostBundle(entry) {
  const r = await build({
    entryPoints: [here(entry)], bundle: true, format: "esm", target: "es2022", write: false, sourcemap: "inline",
    alias: {
      "@graftweb/protocol/manifest": here("../protocol/src/manifest/validate.ts"),
      "@graftweb/protocol/standard-schema": here("../protocol/src/standard-schema.ts"),
      "@graftweb/protocol": here("../protocol/src/index.ts"),
    },
  });
  return r.outputFiles[0].contents;
}
// "/": the loader against the router alone; "/full": the whole host SDK (createHost).
const pages = { "/": hostBundle("./src/host-page.ts"), "/full": hostBundle("./src/full-host.ts") };

// The storage test page and its worker (tests/storage.spec.ts).
const storageAlias = {
  "@graftweb/protocol/manifest": here("../protocol/src/manifest/validate.ts"),
  "@graftweb/protocol/standard-schema": here("../protocol/src/standard-schema.ts"),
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

// The runtime origin: the handler of graft-runtime serve, which serves as the Cloudflare Worker does.
const runtime = createRuntimeHandler({ site, hosts: [hostOrigin] });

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
  if (p in storageBundles) return js(storageBundles[p]);
  res.writeHead(404).end();
}

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://" + req.headers.host);
  const h = url.hostname;
  const go = h === "localhost" ? () => host(req, res, url) : h.endsWith(".localhost") ? () => runtime(req, res) : null;
  if (!go) { res.writeHead(421).end(); return; }
  go().catch((e) => { res.writeHead(500).end(String(e?.stack ?? e)); });
});

server.listen(port, () => console.log("graft e2e server on " + hostOrigin));
