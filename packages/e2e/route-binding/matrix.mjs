#!/usr/bin/env node
// The compatibility matrix from results/*.jsonl (apps.spec.ts and webdriver.mjs): one row per app, one column per
// label and browser; a cell is ✅ and the number of steps, or ❌ and the failed steps (info steps in parentheses).
//
//   node matrix.mjs > results/matrix.md
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("./results/", import.meta.url));
const runs = {};
for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort() : []) {
  for (const line of fs.readFileSync(dir + f, "utf8").split("\n").filter(Boolean)) {
    const r = JSON.parse(line);
    const col = f.replace(/\.jsonl$/, "");
    (runs[col] ??= {})[r.app] = r.rec;
  }
}
const cols = Object.keys(runs);
const apps = [...new Set(cols.flatMap((c) => Object.keys(runs[c])))];
const cell = (rec) => {
  if (!rec) return "–";
  const bad = rec.filter((x) => !x.ok && !x.info).map((x) => x.step);
  const info = rec.filter((x) => !x.ok && x.info).map((x) => "(" + x.step + ")");
  return (bad.length ? "❌ " + bad.join(", ") : "✅ " + rec.length) + (info.length ? " " + info.join(", ") : "");
};
let md = "| app | " + cols.join(" | ") + " |\n|---|" + cols.map(() => "---|").join("") + "\n";
for (const a of apps) md += "| " + a + " | " + cols.map((c) => cell(runs[c][a])).join(" | ") + " |\n";
process.stdout.write(md);
