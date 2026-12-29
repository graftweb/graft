// Builds the runtime origin's static site into dist/site (docs/design/01 §3.4–3.5).
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { carryPrevious } from "./carry.mjs";
import { COMMON, RULES, loaderHeaders } from "./deploy/headers.mjs";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const out = here("./dist/site/");
const alias = {
  "@graftweb/protocol/standard-schema": here("../protocol/src/standard-schema.ts"),
  "@graftweb/protocol/history-shim": here("../protocol/src/history-shim.ts"),
  "@graftweb/protocol": here("../protocol/src/index.ts"),
};

async function bundle(entry, format = "esm") {
  const r = await build({
    entryPoints: [here(entry)], bundle: true, format, target: "es2022", minify: true, write: false,
    alias, legalComments: "none", sourcemap: false,
  });
  return r.outputFiles[0].contents;
}

await rm(out, { recursive: true, force: true });
await mkdir(out + "__graft/sdk", { recursive: true });

const loader = await bundle("./src/loader.ts");
const sw = await bundle("./src/sw.ts");
const early = await bundle("./src/early.ts");
// A classic script: it runs before any of the app's scripts, module scripts included.
const history = await bundle("./src/history.ts", "iife");
// Classic too, and first: the host's theme is on <html> before the document paints.
const context = await bundle("./src/context.ts", "iife");
// The app SDK for apps without a build step: import { connect } from "/__graft/sdk/app.js" (docs/design/04 §SDK.2).
// Split: what an app loads on first use (storage, streams) is a chunk of its own, fetched only by apps that use it.
const sdkBuild = await build({
  entryPoints: { app: here("../app/src/index.ts") }, bundle: true, splitting: true, format: "esm", target: "es2022", minify: true,
  write: false, alias, legalComments: "none", outdir: out + "__graft/sdk", chunkNames: "chunks/[name]-[hash]", metafile: true,
});
const sdkFiles = sdkBuild.outputFiles.map((o) => ({ name: o.path.slice((out + "__graft/sdk/").length), contents: o.contents }));
const sdk = sdkFiles.find((o) => o.name === "app.js").contents;
const sdkChunks = Object.fromEntries(Object.entries(sdkBuild.metafile.outputs)
  .map(([path, o]) => [path.slice(path.indexOf("__graft/sdk/") + "__graft/sdk/".length), Object.keys(o.inputs)]));
const loaderName = "init-" + createHash("sha256").update(loader).digest("hex").slice(0, 10) + ".js";
await writeFile(out + "__graft/" + loaderName, loader);
await writeFile(out + "__graft/sw.js", sw);
await writeFile(out + "__graft/early.js", early);
await writeFile(out + "__graft/history.js", history);
await writeFile(out + "__graft/context.js", context);
await mkdir(out + "__graft/sdk/chunks", { recursive: true });
for (const o of sdkFiles) await writeFile(out + "__graft/sdk/" + o.name, o.contents);
await writeFile(out + "__graft/init.html",
  '<!doctype html><html><head><meta charset="utf-8"><script src="/__graft/context.js"></script><title>Graft</title><meta name="robots" content="noindex">' +
  '<script type="module" src="/__graft/' + loaderName + '"></script></head><body></body></html>\n');
await writeFile(out + "__graft/runtime.json", JSON.stringify({ hosts: ["*"] }, null, 2) + "\n");

// Netlify / Cloudflare Pages: the table of deploy/headers.mjs as _headers. The loader's headers go on every path,
// because the catch-all answers any path with the loader page; without its Cache-Control there, since these hosts
// combine the values of every matching rule and their default for the page (max-age=0, must-revalidate) is right.
const block = (path, h) => [path, ...Object.entries(h).map(([k, v]) => "  " + k + ": " + v), ""];
const { "Cache-Control": _pageCache, ...loaderAll } = loaderHeaders("*");
await writeFile(out + "_headers", [
  ...block("/*", { ...COMMON, ...loaderAll }),
  ...RULES.flatMap(([p, h]) => block(p, Object.fromEntries(Object.entries(h).filter(([k]) => k !== "Content-Type" || p.endsWith(".json"))))),
].join("\n"));
// The catch-all: every path the site has no file for answers with the loader page.
//  - Cloudflare Pages and Workers static assets ("single-page-application"): an index.html at the root, which they
//    serve for unmatched paths. No _redirects: Pages applies redirects before its files, so "/* ... 200" would hide them.
//  - Netlify: a rewrite in netlify.toml, which yields to existing files.
//  - The Worker of deploy/cloudflare and nginx.conf.example map paths themselves.
await writeFile(out + "index.html", await readFile(out + "__graft/init.html"));
await writeFile(out + "netlify.toml", [
  "[[redirects]]", '  from = "/__graft/init"', '  to = "/__graft/init.html"', "  status = 200", "",
  "[[redirects]]", '  from = "/*"', '  to = "/__graft/init.html"', "  status = 200", "",
].join("\n"));
// Cloudflare Workers static assets (deploy/cloudflare): the Worker sets headers and routes, so these stay out.
await writeFile(out + ".assetsignore", ["_headers", "netlify.toml", "nginx.conf.example", ""].join("\n"));
await writeFile(out + "nginx.conf.example", (await readFile(here("./deploy/nginx.conf.example"), "utf8")).replace("__LOADER__", loaderName));

// The hashed files of the release before (GRAFT_RUNTIME_PREVIOUS: the root of its @graftweb/runtime package, set by
// scripts/release/build-assets.sh). While a deployment replaces that release, and after it, pages and SDKs of the old
// one still ask for their loader and chunks; Cloudflare Workers serve only the assets of their own version.
const previous = process.env.GRAFT_RUNTIME_PREVIOUS ? await carryPrevious(process.env.GRAFT_RUNTIME_PREVIOUS, out) : undefined;

const sizes = { loader: loader.length, sw: sw.length, early: early.length, history: history.length, context: context.length, sdk: sdk.length };
await writeFile(here("./dist/site.json"), JSON.stringify({ loader: "/__graft/" + loaderName, sizes, sdkChunks, ...(previous ? { previous } : {}) }, null, 2) + "\n");
console.log("runtime site:", JSON.stringify(sizes));

