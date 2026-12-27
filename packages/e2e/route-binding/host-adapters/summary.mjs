import { readdirSync, readFileSync } from "node:fs";
// The steps of results/<target>.<browser>.json: node summary.mjs [part of a name].
const dir = new URL("./results/", import.meta.url);
const f = process.argv[2];
for (const n of readdirSync(dir).filter((n) => n.endsWith(".json") && (!f || n.includes(f))).sort()) {
  const o = JSON.parse(readFileSync(new URL(n, dir)));
  console.log("== " + o.target + " / " + o.browser + (o.errors.length ? "  ERR " + o.errors.join(" | ").slice(0, 300) : ""));
  for (const s of o.steps) {
    const mark = s.ok ? "  ok " : s.known ? "  kn " : "  XX ";
    console.log(mark + s.label.padEnd(28) + " host=" + s.got.url + " products=" + s.got.products + " panel=" + s.got.panel + " len=" + s.len + (s.rsc.length ? " RSC=" + s.rsc.length : "") + " ev=[" + s.events.join("; ") + "]");
  }
}
