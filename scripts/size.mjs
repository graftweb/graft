#!/usr/bin/env node
// Size of the SDKs as pages load them (docs/design/04 §SDK.2): esbuild bundle, minified, split
// into chunks, gzip -9. "core" is what connect() (app) or createHost() (host) loads up front: the
// entry chunk and the chunks it imports statically. The other rows are chunks loaded on first use.
// Sources are measured directly, so no build is needed.
//
//   npm run size                                  print the sizes
//   npm run size -- --modules                     also the largest inputs of each core
//   npm run size -- --check                       fail when over the budgets below
//   npm run size -- --max-core <B> --max-storage <B> --max-host-core <B>   other budgets (gzip bytes)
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
const budgets = {
  core: num("--max-core") ?? 10.5 * KiB,
  storage: num("--max-storage") ?? 6 * KiB,
  hostCore: num("--max-host-core") ?? 48 * KiB,
  hostStorage: 20 * KiB,
  hostInstall: 9 * KiB,
};
const check = args.includes("--check") || ["--max-core", "--max-storage", "--max-host-core"].some((a) => num(a) !== undefined);

const src = (p) => here("../packages/" + p);
const alias = {
  "@graftweb/protocol/manifest": src("protocol/src/manifest/validate.ts"),
  "@graftweb/protocol/standard-schema": src("protocol/src/standard-schema.ts"),
  "@graftweb/protocol": src("protocol/src/index.ts"),
  "@graftweb/app/storage": src("app/src/storage/index.ts"),
  "@graftweb/app": src("app/src/index.ts"),
  "@graftweb/pack/hash": src("pack/src/hash.ts"),
  "@graftweb/pack": src("pack/src/index.ts"),
  "@graftweb/host": src("host/src/index.ts"),
};
const base = (p) => p.slice(p.lastIndexOf("/") + 1);

/** Bundle an entry; its chunks split into the core and the ones loaded on first use. */
async function bundle(contents) {
  const result = await build({
    stdin: { contents, resolveDir: here("../"), loader: "js" },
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
    alias,
  });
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
  const rest = js.filter((k) => !core.has(k));
  return {
    core: measure(core),
    /** The chunks outside the core with an input matching re. */
    lazy: (re) => measure(rest.filter((k) => Object.keys(outputs[k].inputs).some((i) => re.test(i)))),
    all: measure(rest),
    modules: () => {
      const inputs = {};
      for (const k of core) for (const [i, v] of Object.entries(outputs[k].inputs)) inputs[i] = (inputs[i] ?? 0) + v.bytesInOutput;
      return Object.entries(inputs).filter(([, n]) => n).sort((a, b) => b[1] - a[1]);
    },
  };
}

const app = await bundle('export { connect, defineContract, transfer } from "@graftweb/app";');
const host = await bundle('export { createHost } from "@graftweb/host";');

const rows = [
  ["core", app.core, budgets.core],
  ["storage", app.lazy(/app\/src\/storage\//), budgets.storage],
  ["standalone", app.lazy(/app\/src\/standalone\./), undefined],
  ["all lazy", app.all, undefined],
  ["host core", host.core, budgets.hostCore],
  // The storage engine and backends: on first storage use, in the page (with a storage worker, there).
  ["host storage", host.lazy(/host\/src\/storage\/local\./), budgets.hostStorage],
  // Package reading and ZIP: installing a package, exporting or importing storage.
  ["host install", host.lazy(/pack\/src\//), budgets.hostInstall],
  ["host lazy", host.all, undefined],
];

const kb = (n) => (n / KiB).toFixed(1) + " KB";
let over = false;
for (const [name, { min, gz }, budget] of rows) {
  const exceeded = budget !== undefined && gz > budget;
  if (exceeded) over = true;
  const note = budget === undefined ? "" : (exceeded ? "  over budget " : "  budget ") + kb(budget);
  console.log(name.padEnd(13) + kb(min).padStart(9) + " min" + kb(gz).padStart(9) + " gzip (" + gz + " B)" + note);
}
if (args.includes("--modules") || args.includes("--verbose")) {
  for (const [name, b] of [["core", app], ["host core", host]]) {
    console.log(name + ":");
    for (const [i, n] of b.modules()) console.log("  " + String(n).padStart(6) + "  " + i.replace(/^.*packages\//, ""));
  }
}
if (check && over) process.exit(1);
