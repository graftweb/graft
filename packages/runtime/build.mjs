// Builds the runtime origin's static site into dist/site (docs/design/01 §3.4–3.5).
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const out = here("./dist/site/");
const alias = { "@graft/protocol": here("../protocol/src/index.ts") };

async function bundle(entry) {
  const r = await build({
    entryPoints: [here(entry)], bundle: true, format: "esm", target: "es2022", minify: true, write: false,
    alias, legalComments: "none", sourcemap: false,
  });
  return r.outputFiles[0].contents;
}

await rm(out, { recursive: true, force: true });
await mkdir(out + "__graft", { recursive: true });

// The app SDK for apps without a build step (docs/design/01 §3.4): /__graft/sdk/app.js, with the storage
// client in a chunk of its own that only apps using storage load (docs/design/04 §SDK.2).
async function bundleSdk() {
  const dir = out + "__graft/sdk/";
  await build({
    entryPoints: { app: here("../app/src/index.ts") }, bundle: true, splitting: true, format: "esm", target: "es2022", minify: true,
    outdir: dir, chunkNames: "chunks/[name]-[hash]", alias, legalComments: "none", sourcemap: false,
  });
  const sizes = {};
  const walk = async (d, prefix) => {
    for (const name of await readdir(d)) {
      const p = d + name;
      if ((await stat(p)).isDirectory()) await walk(p + "/", prefix + name + "/");
      else sizes[prefix + name] = (await stat(p)).size;
    }
  };
  await walk(dir, "");
  return sizes;
}

const loader = await bundle("./src/loader.ts");
const sw = await bundle("./src/sw.ts");
const loaderName = "init-" + createHash("sha256").update(loader).digest("hex").slice(0, 10) + ".js";
await writeFile(out + "__graft/" + loaderName, loader);
await writeFile(out + "__graft/sw.js", sw);
await writeFile(out + "__graft/init.html",
  '<!doctype html><html><head><meta charset="utf-8"><title>Graft</title><meta name="robots" content="noindex">' +
  '<script type="module" src="/__graft/' + loaderName + '"></script></head><body></body></html>\n');
await writeFile(out + "__graft/runtime.json", JSON.stringify({ hosts: ["*"] }, null, 2) + "\n");
const sdk = await bundleSdk();

// Netlify / Cloudflare Pages
const common = [
  "  Cross-Origin-Resource-Policy: cross-origin",
  "  Origin-Agent-Cluster: ?1",
  "  X-Content-Type-Options: nosniff",
  "  Referrer-Policy: no-referrer",
];
const loaderHeaders = [
  "  Content-Security-Policy: default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors *",
  "  Cross-Origin-Embedder-Policy: require-corp",
  "  Cache-Control: no-cache",
];
await writeFile(out + "_headers", [
  "/*", ...common, ...loaderHeaders, "",
  "/__graft/sw.js", "  Service-Worker-Allowed: /", "  Cache-Control: no-cache", "",
  "/__graft/init-*", "  Cache-Control: public, max-age=31536000, immutable", "",
  "/__graft/runtime.json", "  Cache-Control: no-cache", "  Content-Type: application/json", "",
  "/__graft/sdk/app.js", "  Cache-Control: no-cache", "",
  "/__graft/sdk/chunks/*", "  Cache-Control: public, max-age=31536000, immutable", "",
].join("\n"));
await writeFile(out + "_redirects", "/__graft/init /__graft/init.html 200\n/* /__graft/init.html 200\n");
await writeFile(out + "nginx.conf.example", (await readFile(here("./deploy/nginx.conf.example"), "utf8")).replace("__LOADER__", loaderName));

const sizes = { loader: loader.length, sw: sw.length, sdk: Object.values(sdk).reduce((a, b) => a + b, 0) };
await writeFile(here("./dist/site.json"), JSON.stringify({ loader: "/__graft/" + loaderName, sdk: Object.keys(sdk).map((p) => "/__graft/sdk/" + p), sizes }, null, 2) + "\n");
console.log("runtime site:", JSON.stringify(sizes));
