import { readdirSync, readFileSync } from "node:fs";
const dir = new URL("./results/", import.meta.url);
const f = process.argv[2];
for (const n of readdirSync(dir).filter((n) => !f || n.includes(f)).sort()) {
  const o = JSON.parse(readFileSync(new URL(n, dir)));
  console.log("== " + o.target + " / " + o.browser + (o.errors.length ? "  ERR " + o.errors.join(" | ").slice(0, 300) : ""));
  for (const s of o.steps) console.log((s.urlOk ? "  ok " : "  XX ") + s.label.padEnd(36) + " url=" + s.url + " slot=" + (s.slot ? JSON.stringify(s.slot.state) : "-") + " mounts=" + s.mounts + "/" + s.frames + " ev=[" + s.events.join("; ") + "]" + (s.rsc.length ? " RSC=" + s.rsc.length : "") + (s.pageMounts !== undefined ? " pageMounts=" + s.pageMounts : "") + (s.params ? " params=" + JSON.stringify(s.params) : "") + (s.note ? " note=" + JSON.stringify(s.note) : ""));
}
