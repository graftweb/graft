#!/usr/bin/env node
// Size of the app SDK as apps load it (docs/design/04 §SDK.2): esbuild bundle, minified, split
// into chunks, gzip -9. "core" is what every app downloads (the entry and its static chunks);
// the storage client is a chunk of its own, loaded on first use.
//
//   node scripts/size.mjs [--modules] [--max-core <gz bytes>] [--max-storage <gz bytes>]
import { build } from "esbuild";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const args = process.argv.slice(2);
const flag = (n) => {
  const i = args.indexOf(n);
  return i < 0 ? undefined : Number(args[i + 1]);
};

const r = await build({
  stdin: { contents: 'export { connect, defineContract, transfer } from "@graft/app";', resolveDir: here("../"), loader: "js" },
  bundle: true, splitting: true, format: "esm", target: "es2022", minify: true, write: false, outdir: "/out", metafile: true,
  alias: { "@graft/app": here("../packages/app/src/index.ts"), "@graft/protocol": here("../packages/protocol/src/index.ts") },
  legalComments: "none",
});

const base = (p) => p.slice(p.lastIndexOf("/") + 1);
const files = new Map(r.outputFiles.map((f) => [base(f.path), f.contents]));
const outputs = r.metafile.outputs;
const entry = Object.keys(outputs).find((k) => outputs[k].entryPoint);
const staticClosure = (start) => {
  const seen = new Set();
  const walk = (k) => {
    if (seen.has(k)) return;
    seen.add(k);
    for (const imp of outputs[k].imports) if (imp.kind === "import-statement") walk(imp.path);
  };
  walk(start);
  return seen;
};
const core = staticClosure(entry);
const size = (keys) => {
  const bufs = [...keys].map((k) => files.get(base(k)));
  const min = bufs.reduce((a, b) => a + b.length, 0);
  const gz = bufs.reduce((a, b) => a + gzipSync(b, { level: 9 }).length, 0);
  return { min, gz };
};
const lazy = Object.keys(outputs).filter((k) => !core.has(k) && k.endsWith(".js"));
const storage = lazy.filter((k) => Object.keys(outputs[k].inputs).some((i) => i.includes("app/src/storage/")));
const report = { core: size(core), storage: size(new Set(storage)), lazy: size(new Set(lazy)) };
console.log(`core     ${report.core.min} B min, ${report.core.gz} B gz`);
console.log(`storage  ${report.storage.min} B min, ${report.storage.gz} B gz`);
console.log(`all lazy ${report.lazy.min} B min, ${report.lazy.gz} B gz`);

if (args.includes("--modules")) {
  const byInput = {};
  for (const k of core) for (const [input, v] of Object.entries(outputs[k].inputs)) byInput[input] = (byInput[input] ?? 0) + v.bytesInOutput;
  for (const [input, bytes] of Object.entries(byInput).sort((a, b) => b[1] - a[1])) if (bytes) console.log(String(bytes).padStart(7), input.replace(/^.*packages\//, ""));
}

const maxCore = flag("--max-core");
const maxStorage = flag("--max-storage");
let failed = false;
if (maxCore !== undefined && report.core.gz > maxCore) { console.error(`core is ${report.core.gz} B gz, over ${maxCore}`); failed = true; }
if (maxStorage !== undefined && report.storage.gz > maxStorage) { console.error(`storage is ${report.storage.gz} B gz, over ${maxStorage}`); failed = true; }
process.exit(failed ? 1 : 0);
