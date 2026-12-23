// Combines bench/results/<browser>.json into one Markdown summary (bench/results/summary.md).
import { readFile, writeFile } from "node:fs/promises";

const browsers = ["chromium", "firefox", "webkit"];
const data = {};
for (const b of browsers) {
  try {
    data[b] = JSON.parse(await readFile(new URL("./results/" + b + ".json", import.meta.url), "utf8"));
  } catch {
    // not run
  }
}
const have = browsers.filter((b) => data[b]);
const lines = [];
const head = (...c) => {
  lines.push("| " + c.join(" | ") + " |", "|" + c.map(() => " --- ").join("|") + "|");
};
const row = (...c) => lines.push("| " + c.map((x) => (x === undefined || x === null ? "—" : String(x))).join(" | ") + " |");
const get = (o, path) => path.split(".").reduce((v, k) => (v == null ? v : v[k]), o);

lines.push("Versions: " + have.map((b) => b + " " + data[b].version).join(", "), "");
lines.push("#### Startup (ms to ready, p50 of 3)", "");
head("case", ...have);
for (const c of ["cold", "secondInstance", "warmAfterTerminate"]) {
  row(c, ...have.map((b) => {
    const s = get(data[b], "startup." + c);
    return s ? s.totalMs + (s.loaderConnected !== undefined ? " (loader " + s.loaderConnected + ", app connected " + s.appConnected + ")" : " (app connected " + s.appConnected + ")") : null;
  }));
}
lines.push("", "#### Calls (ms: p50 / p99; mean with 50 ms host long tasks every 100 ms)", "");
head("path", ...have);
for (const p of ["hostToApp", "appToHost", "appToHostToApp"]) {
  row(p, ...have.map((b) => {
    const i = get(data[b], "calls.idle." + p);
    const l = get(data[b], "calls.hostLongTasks50msEvery100ms." + p);
    return i && l ? i.p50 + " / " + i.p99 + "; busy mean " + l.mean + ", max " + l.max : null;
  }));
}
lines.push("", "#### App → host payload (ms p50: clone / transfer)", "");
head("size", ...have);
for (const s of ["1KiB", "64KiB", "1MiB", "16MiB", "64MiB"]) {
  row(s, ...have.map((b) => {
    const v = get(data[b], "payloadAppToHost." + s);
    return v ? v.clone.p50 + " / " + v.transfer.p50 : null;
  }));
}
row("PortStream 256 MiB host → app", ...have.map((b) => (data[b].portStream ? data[b].portStream.MBps + " MB/s" : null)));
lines.push("", "#### Events", "");
head("case", ...have);
for (const k of ["1 segments", "2 segments", "5 segments", "10 segments"]) {
  row("awaitable, " + k + " (p50 / p99 ms)", ...have.map((b) => {
    const v = get(data[b], "awaitableChain." + k);
    return v ? v.p50 + " / " + v.p99 : null;
  }));
}
row("10 000 fire-and-forget to 10 apps: emit / all delivered (ms)", ...have.map((b) => {
  const v = data[b].fireAndForget10k;
  return v ? v.hostEmitMs + " / " + v.lastDeliveredAfterMs : null;
}));
lines.push("", "#### Storage (an app in an iframe; engine on the host page or in the storage worker)", "");
head("measure", ...have);
const st = (b, m, k) => get(data[b], "storage." + m + "." + k);
for (const m of ["page", "worker"]) {
  row(m + ": backend", ...have.map((b) => st(b, m, "backend")));
  row(m + ": 1 KiB files, writes/s (32 in flight) · sequential ms each", ...have.map((b) => (st(b, m, "small") ? st(b, m, "small").writesPerSec + " · " + st(b, m, "small").writeSeqMsEach : null)));
  row(m + ": read N small files (ms) · list (ms) · N", ...have.map((b) => (st(b, m, "small") ? st(b, m, "small").readMs + " · " + st(b, m, "small").listMs + " · " + st(b, m, "small").n : null)));
  row(m + ": 100 MiB stream write / read MB/s · blob() ms", ...have.map((b) => (st(b, m, "large") ? st(b, m, "large").writeMBps + " / " + st(b, m, "large").readMBps + " · " + st(b, m, "large").blobMs : null)));
}
lines.push("", "#### Memory (PSS of all browser processes, MiB)", "");
head("apps", ...have);
row("0 (host page)", ...have.map((b) => get(data[b], "memory.baseMiB")));
for (const n of ["1 apps", "5 apps", "10 apps"]) row(n, ...have.map((b) => {
  const v = get(data[b], "memory." + n);
  return v ? v.totalMiB + " (" + v.perAppMiB + " per app)" : null;
}));
const md = lines.join("\n") + "\n";
await writeFile(new URL("./results/summary.md", import.meta.url), md);
process.stdout.write(md);
