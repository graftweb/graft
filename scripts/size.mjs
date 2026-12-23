#!/usr/bin/env node
// Size of the app SDK as an app bundles it (docs/design/04 §SDK.2): esbuild with minification and
// code splitting, gzip -9. "core" is what connect() loads up front (its chunk and the chunks it
// imports statically); "storage" and "standalone" are loaded on first use.
//
// The repository's tsconfig paths point esbuild at the packages' sources, so no build is needed.
//
//   npm run size                             print the sizes
//   npm run size -- --check                  also fail when over budget
import { build } from "esbuild";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const KiB = 1024;
/** gzip budgets, bytes */
const budgets = { core: 8 * KiB, storage: 6 * KiB };

const result = await build({
  stdin: { contents: 'export { connect } from "@graft/app";', resolveDir: root, loader: "js" },
  bundle: true,
  minify: true,
  format: "esm",
  splitting: true,
  outdir: "size-out",
  write: false,
  metafile: true,
  logLevel: "warning",
  platform: "browser",
});

const files = new Map(result.outputFiles.map((f) => [f.path.slice(f.path.indexOf("size-out")), f.contents]));
const outputs = Object.entries(result.metafile.outputs).filter(([p]) => p.endsWith(".js"));
const entry = outputs.find(([, o]) => o.entryPoint !== undefined)?.[0];
if (!entry) throw new Error("no entry chunk");

const bytes = (path) => files.get(path) ?? new Uint8Array();
const measure = (paths) => {
  let min = 0;
  let gz = 0;
  for (const p of paths) {
    const b = bytes(p);
    min += b.length;
    gz += gzipSync(b, { level: 9 }).length;
  }
  return { min, gz };
};

/** The entry and every chunk it reaches through static imports. */
const eager = new Set();
const visit = (p) => {
  if (eager.has(p)) return;
  eager.add(p);
  for (const i of result.metafile.outputs[p]?.imports ?? []) if (i.kind === "import-statement") visit(i.path);
};
visit(entry);

const lazy = (re) => outputs.filter(([p, o]) => !eager.has(p) && Object.keys(o.inputs).some((i) => re.test(i))).map(([p]) => p);

const rows = [
  ["core", measure([...eager]), budgets.core],
  ["storage", measure(lazy(/app\/(src|dist)\/storage\//)), budgets.storage],
  ["standalone", measure(lazy(/app\/(src|dist)\/standalone\./)), undefined],
];

const kb = (n) => (n / KiB).toFixed(1) + " KB";
let over = false;
for (const [name, { min, gz }, budget] of rows) {
  const flag = budget !== undefined && gz > budget ? "  over budget " + kb(budget) : budget !== undefined ? "  budget " + kb(budget) : "";
  if (budget !== undefined && gz > budget) over = true;
  console.log(name.padEnd(11) + kb(min).padStart(9) + " min" + kb(gz).padStart(9) + " gzip" + flag);
}
if (process.argv.includes("--verbose")) {
  const inputs = {};
  for (const p of eager) for (const [i, v] of Object.entries(result.metafile.outputs[p].inputs)) inputs[i] = (inputs[i] ?? 0) + v.bytesInOutput;
  for (const [i, n] of Object.entries(inputs).sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log("  " + String(n).padStart(6) + "  " + i.replace(/^.*packages\//, ""));
}
if (over && process.argv.includes("--check")) process.exit(1);
