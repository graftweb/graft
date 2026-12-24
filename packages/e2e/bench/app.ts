// The app of the benchmarks: methods the bench host page drives (bench/bench.spec.ts).
import { connect, transfer } from "@graftweb/app";
import { readableFromPort } from "@graftweb/protocol";

const app = await connect();
const now = () => performance.now();

function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { n: s.length, p50: r(q(0.5)), p99: r(q(0.99)), p999: r(q(0.999)), max: r(s[s.length - 1]!), mean: r(s.reduce((a, b) => a + b, 0) / s.length), over10ms: s.filter((x) => x > 10).length };
}

async function timed(n: number, fn: () => Promise<unknown>) {
  for (let i = 0; i < Math.min(20, n); i++) await fn();
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = now();
    await fn();
    out.push(now() - t);
  }
  return stats(out);
}

let ticks = 0;
let firstTick = 0;
let lastTick = 0;
app.on(
  "bench.tick",
  () => {
    if (ticks++ === 0) firstTick = now();
    lastTick = now();
  },
  { from: "host" },
);
app.on("bench.chain", (p: { n: number }) => ({ n: p.n + 1 }), { from: "host", priority: Number(new URL(location.href).searchParams.get("prio") ?? "0") });

const opts = { allow: "*" as const };
app.expose("bench.echo", (x: unknown) => x, opts);
app.expose("bench.rttHost", (n: number) => timed(n, () => app.call("host", "bench.echo", 1)), opts);
app.expose("bench.rttApp", (target: string, n: number) => timed(n, () => app.call(target, "bench.echo", 1)), opts);
app.expose(
  "bench.payload",
  async (size: number, n: number) => {
    const clone = await timed(n, () => app.call("host", "bench.echo", new Uint8Array(size)));
    const moved = await timed(n, () => {
      const b = new Uint8Array(size);
      return app.with({ transfer: [b.buffer] }).call("host", "bench.sink", b);
    });
    return { clone, transfer: moved };
  },
  opts,
);
app.expose(
  "bench.stream",
  async (mib: number) => {
    const t = now();
    const rs = (await app.call("host", "bench.stream", mib)) as ReadableStream<Uint8Array>;
    let bytes = 0;
    const reader = rs.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
    }
    return { bytes, ms: Math.round(now() - t) };
  },
  opts,
);
app.expose(
  "bench.ticks",
  () => {
    const r = { ticks, ms: Math.round((lastTick - firstTick) * 10) / 10 };
    ticks = 0;
    return r;
  },
  opts,
);
app.expose("bench.peekTicks", () => ({ ticks, ms: Math.round((lastTick - firstTick) * 10) / 10 }), opts);
app.expose(
  "bench.storageSmall",
  async (n: number, size: number) => {
    const root = (await app.storage.app()) as import("@graftweb/app").Directory;
    const dir = root.dir("small-" + n + "-" + Date.now());
    await dir.create();
    const data = new Uint8Array(size).fill(7);
    let t = now();
    const writes: Array<Promise<unknown>> = [];
    for (let i = 0; i < n; i++) {
      writes.push(dir.file("f" + i).write(data));
      if (writes.length >= 32) await Promise.all(writes.splice(0));
    }
    await Promise.all(writes);
    const writeMs = now() - t;
    t = now();
    const seq = Math.min(n, 500);
    for (let i = 0; i < seq; i++) await dir.file("f" + i).write(data);
    const writeSeqMs = (now() - t) / seq;
    t = now();
    const reads: Array<Promise<unknown>> = [];
    for (let i = 0; i < n; i++) {
      reads.push(dir.file("f" + i).bytes());
      if (reads.length >= 32) await Promise.all(reads.splice(0));
    }
    await Promise.all(reads);
    const readMs = now() - t;
    t = now();
    const listed = (await dir.entries()).length;
    const listMs = now() - t;
    t = now();
    await dir.delete({ recursive: true });
    const deleteMs = now() - t;
    const r = (x: number) => Math.round(x * 10) / 10;
    return { n, size, writeMs: r(writeMs), writesPerSec: Math.round((n / writeMs) * 1000), writeSeqMsEach: r(writeSeqMs), readMs: r(readMs), listMs: r(listMs), listed, deleteMs: r(deleteMs) };
  },
  opts,
);
app.expose(
  "bench.storageLarge",
  async (mib: number) => {
    const root = (await app.storage.app()) as import("@graftweb/app").Directory;
    const f = root.file("large.bin");
    let t = now();
    const ws = await f.writeStream({ sizeHint: mib << 20 });
    const w = ws.getWriter();
    const chunk = new Uint8Array(1 << 20).fill(3);
    for (let i = 0; i < mib; i++) await w.write(chunk);
    await w.close();
    const writeMs = now() - t;
    t = now();
    let bytes = 0;
    const reader = f.readStream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
    }
    const readMs = now() - t;
    t = now();
    const blob = await f.blob();
    const blobMs = now() - t;
    await f.delete();
    const mbps = (ms: number) => Math.round(((mib * 1.048576) / ms) * 1000);
    return { mib, bytes, blobSize: blob.size, writeMs: Math.round(writeMs), readMs: Math.round(readMs), blobMs: Math.round(blobMs * 10) / 10, writeMBps: mbps(writeMs), readMBps: mbps(readMs) };
  },
  opts,
);
// Fan-out: k subscriptions of this document to bench.fan, each counting what it gets.
let fanCount = 0;
let fanOffs: Array<() => void> = [];
app.expose(
  "bench.fanSubscribe",
  async (k: number) => {
    for (const off of fanOffs) off();
    fanOffs = [];
    fanCount = 0;
    const subs = Array.from({ length: k }, () => app.on("bench.fan", () => void fanCount++, { from: "host" }));
    await Promise.all(subs.map((s) => s.subscribed));
    fanOffs = subs;
  },
  opts,
);
app.expose("bench.fanCount", () => fanCount, opts);
// A PortStream read with a given window (docs/design/02 §8.1): the host writes into the other end.
app.expose(
  "bench.portRead",
  async (port: MessagePort, window: number) => {
    const t = now();
    let bytes = 0;
    const reader = readableFromPort(port, { window }).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += (value as Uint8Array).byteLength;
    }
    return { bytes, ms: Math.round(now() - t) };
  },
  opts,
);
app.expose("bench.transferProbe", () => transfer(new Uint8Array(4)), opts);

app.ready();
