#!/usr/bin/env node
// Builds the demo site (.github/workflows/pages.yml): the example hosts, the browser check page and the
// packages' dist/ they import, laid out as in the repository so that their import maps still resolve.
//
//   node examples/build-site.mjs [--out _site] [--runtime https://{app}.graftrun.top]
//
// Run `npm run build` and build examples/apps/vite-orders first.
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const out = resolve(arg("--out", "_site"));
const runtime = arg("--runtime", "https://{app}.graftrun.top");
if (!runtime.includes("{app}")) throw new Error("--runtime must contain {app}");

const exists = (p) => stat(p).then(() => true, () => false);
const copy = async (rel) => {
  const from = join(repo, rel);
  if (!(await exists(from))) throw new Error(rel + " is missing: build it first");
  await cp(from, join(out, rel), { recursive: true });
};

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
for (const p of ["protocol", "host", "app", "pack"]) await copy("packages/" + p + "/dist");
for (const e of ["host", "erp", "check", "apps/vanilla-notes"]) await copy("examples/" + e);
await copy("examples/apps/vite-orders/dist");

// The pages' runtime origin: the public one instead of the local test server's.
async function rewrite(rel, from, to) {
  const p = join(out, rel);
  const s = await readFile(p, "utf8");
  if (!s.includes(from)) throw new Error(rel + ": the runtime origin to replace was not found");
  await writeFile(p, s.replace(from, to));
}
await rewrite("examples/host/main.js", '"http://{app}.localhost:8788"', JSON.stringify(runtime));
await rewrite("examples/erp/main.js", 'location.protocol + "//{app}." + location.host', JSON.stringify(runtime));
await rewrite("examples/check/check.js", 'location.protocol + "//{app}." + location.host', JSON.stringify(runtime));

await writeFile(join(out, ".nojekyll"), "");
await writeFile(
  join(out, "index.html"),
  `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Graft demos</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:42rem;padding:0 1rem}code{font-size:90%}</style></head>
<body>
<h1>Graft</h1>
<p>Sandboxed apps in a host page: each app is a package of files loaded into an iframe on a runtime origin of its own,
talking to the host through methods and events, keeping its data in the host's storage.</p>
<ul>
  <li><a href="examples/host/">Host demo</a>: two apps, host methods, events, hibernation, diagnostics.</li>
  <li><a href="examples/erp/">ERP demo</a>: an app generated, packed, previewed as a draft and published in the browser.</li>
  <li><a href="examples/check/">Browser check</a>: runs Graft's probes in your browser; copy the JSON and send it back.</li>
</ul>
<p>Runtime origin: <code>${runtime}</code>. Source: <a href="https://github.com/webpodjs/graft">github.com/webpodjs/graft</a>.</p>
</body>
</html>
`,
);
console.log("demo site in " + out + " (runtime " + runtime + ")");
