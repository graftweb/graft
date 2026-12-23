// Builds the runtime origin's static site into dist/site (docs/design/01 §3.4–3.5).
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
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
await mkdir(out + "__graft/sdk", { recursive: true });

const loader = await bundle("./src/loader.ts");
const sw = await bundle("./src/sw.ts");
const early = await bundle("./src/early.ts");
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
await mkdir(out + "__graft/sdk/chunks", { recursive: true });
for (const o of sdkFiles) await writeFile(out + "__graft/sdk/" + o.name, o.contents);
await writeFile(out + "__graft/init.html",
  '<!doctype html><html><head><meta charset="utf-8"><title>Graft</title><meta name="robots" content="noindex">' +
  '<script type="module" src="/__graft/' + loaderName + '"></script></head><body></body></html>\n');
await writeFile(out + "__graft/runtime.json", JSON.stringify({ hosts: ["*"] }, null, 2) + "\n");

// Netlify / Cloudflare Pages
const common = [
  "  Cross-Origin-Resource-Policy: cross-origin",
  "  Origin-Agent-Cluster: ?1",
  "  X-Content-Type-Options: nosniff",
  "  Referrer-Policy: no-referrer",
];
// On every path, because the catch-all answers any path with the loader page. No Cache-Control here: these hosts
// combine the values of every matching rule, and their default for the page (max-age=0, must-revalidate) is right.
const loaderHeaders = [
  "  Content-Security-Policy: default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors *",
  "  Cross-Origin-Embedder-Policy: require-corp",
];
await writeFile(out + "_headers", [
  "/*", ...common, ...loaderHeaders, "",
  "/__graft/sw.js", "  Service-Worker-Allowed: /", "  Cache-Control: no-cache", "",
  "/__graft/init-*", "  Cache-Control: public, max-age=31536000, immutable", "",
  "/__graft/runtime.json", "  Cache-Control: no-cache", "  Content-Type: application/json", "",
  "/__graft/early.js", "  Cache-Control: no-cache", "",
  "/__graft/sdk/app.js", "  Cache-Control: no-cache", "",
  "/__graft/sdk/chunks/*", "  Cache-Control: public, max-age=31536000, immutable", "",
].join("\n"));
await writeFile(out + "_redirects", "/__graft/init /__graft/init.html 200\n/* /__graft/init.html 200\n");
await writeFile(out + "nginx.conf.example", (await readFile(here("./deploy/nginx.conf.example"), "utf8")).replace("__LOADER__", loaderName));

const sizes = { loader: loader.length, sw: sw.length, early: early.length, sdk: sdk.length };
await writeFile(here("./dist/site.json"), JSON.stringify({ loader: "/__graft/" + loaderName, sizes, sdkChunks }, null, 2) + "\n");
console.log("runtime site:", JSON.stringify(sizes));
