#!/usr/bin/env node
// Size of the app SDK as apps load it (docs/design/04 §SDK.2): esbuild bundle, minified, split
// into chunks, gzip -9. "core" is what connect() loads up front (the entry chunk and the chunks it
// imports statically); "storage" and "standalone" are chunks loaded on first use. Sources are
// measured directly, so no build is needed.
//
//   npm run size                                  print the sizes
//   npm run size -- --modules                     also the largest inputs of the core
//   npm run size -- --check                       fail when over the budgets below
//   npm run size -- --max-core <B> --max-storage <B>   other budgets (gzip bytes)
import { build } from "esbuild";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const args = process.argv.slice(2);
const num = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : Number(args[i + 1]);
};
const KiB = 1024;
/** gzip budgets, bytes (docs/design/04 §SDK.2) */
const budgets = { core: num("--max-core") ?? 10 * KiB, storage: num("--max-storage") ?? 6 * KiB };
const check = args.includes("--check") || num("--max-core") !== undefined || num("--max-storage") !== undefined;

const result = await build({
  stdin: { contents: 'export { connect, defineContract, transfer } from "@graftweb/app";', resolveDir: here("../"), loader: "js" },
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  splitting: true,
  outdir: "/size-out",
  write: false,
  metafile: true,
  legalComments: "none",
  logLevel: "warning",
  alias: { "@graftweb/app": here("../packages/app/src/index.ts"), "@graftweb/protocol": here("../packages/protocol/src/index.ts") },
});

const base = (p) => p.slice(p.lastIndexOf("/") + 1);
const files = new Map(result.outputFiles.map((f) => [base(f.path), f.contents]));
const outputs = result.metafile.outputs;
const js = Object.keys(outputs).filter((k) => k.endsWith(".js"));
const entry = js.find((k) => outputs[k].entryPoint !== undefined);
if (!entry) throw new Error("no entry chunk");

/** The entry and every chunk it reaches through static imports. */
const core = new Set();
const walk = (k) => {
  if (core.has(k)) return;
  core.add(k);
  for (const i of outputs[k].imports) if (i.kind === "import-statement") walk(i.path);
};
walk(entry);

const measure = (keys) => {
  let min = 0;
  let gz = 0;
  for (const k of keys) {
    const b = files.get(base(k)) ?? new Uint8Array();
    min += b.length;
    gz += gzipSync(b, { level: 9 }).length;
  }
  return { min, gz };
};
const lazy = (re) => js.filter((k) => !core.has(k) && Object.keys(outputs[k].inputs).some((i) => re.test(i)));

const rows = [
  ["core", measure(core), budgets.core],
  ["storage", measure(lazy(/app\/src\/storage\//)), budgets.storage],
  ["standalone", measure(lazy(/app\/src\/standalone\./)), undefined],
  ["all lazy", measure(js.filter((k) => !core.has(k))), undefined],
];

const kb = (n) => (n / KiB).toFixed(1) + " KB";
let over = false;
for (const [name, { min, gz }, budget] of rows) {
  const exceeded = budget !== undefined && gz > budget;
  if (exceeded) over = true;
  const note = budget === undefined ? "" : (exceeded ? "  over budget " : "  budget ") + kb(budget);
  console.log(name.padEnd(11) + kb(min).padStart(9) + " min" + kb(gz).padStart(9) + " gzip (" + gz + " B)" + note);
}
if (args.includes("--modules") || args.includes("--verbose")) {
  const inputs = {};
  for (const k of core) for (const [i, v] of Object.entries(outputs[k].inputs)) inputs[i] = (inputs[i] ?? 0) + v.bytesInOutput;
  for (const [i, n] of Object.entries(inputs).sort((a, b) => b[1] - a[1])) if (n) console.log("  " + String(n).padStart(6) + "  " + i.replace(/^.*packages\//, ""));
}
if (check && over) process.exit(1);
