// The host page of the benchmarks (bench/bench.spec.ts): a real createHost with apps in iframes.
import { createHost, type AppInstance } from "@graftweb/host";
import { transfer } from "@graftweb/protocol";

const q = new URLSearchParams(location.search);
const storage = q.get("storage") ?? "page";
const t0 = performance.now();
const host = await createHost({
  name: "bench",
  runtime: { origin: location.protocol + "//{app}." + location.host },
  storage: "auto",
  ...(storage === "worker" ? { storageWorker: new Worker("/storage-worker.js", { type: "module" }) } : {}),
  policy: { maxLiveInstances: 32, callTimeoutMs: 120_000, maxTimeoutMs: 600_000, storageQuota: { app: 2 ** 31 } },
});
const hostReadyMs = performance.now() - t0;

host.expose("bench.echo", (x: unknown) => x);
host.expose("bench.sink", (x: Uint8Array) => x.byteLength);
host.expose("bench.stream", (mib: number) => {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent >= mib) return c.close();
      sent++;
      c.enqueue(new Uint8Array(1 << 20).fill(sent & 0xff));
    },
  });
});

const appJs = await (await fetch("/bench-app.js")).text();
const instances = new Map<string, AppInstance>();
let longTimer: ReturnType<typeof setInterval> | null = null;

function files(id: string) {
  return {
    "graft.json": JSON.stringify({ graft: 1, id, version: "1.0.0", entry: "/index.html" }),
    "index.html": '<!doctype html><meta charset="utf-8"><title>' + id + '</title><script type="module" src="/app.js"></script>',
    "app.js": appJs,
  };
}

const api = {
  hostReadyMs,
  storageInfo: () => (host.storage as unknown as { info(): unknown }).info?.(),
  async install(id: string) {
    await host.apps.install({ files: files(id) });
    return id;
  },
  /** An app with SQLite: its bundle and sqlite3.wasm in its package. */
  async installSqlite(id: string) {
    const js = await (await fetch("/sqlite-app.js")).text();
    const wasm = new Uint8Array(await (await fetch("/sqlite3.wasm")).arrayBuffer());
    await host.apps.install({
      files: {
        "graft.json": JSON.stringify({ graft: 1, id, version: "1.0.0", entry: "/index.html" }),
        "index.html": '<!doctype html><meta charset="utf-8"><title>' + id + '</title><script type="module" src="/app.js"></script>',
        "app.js": js,
        "sqlite3.wasm": wasm,
      },
    });
    return id;
  },
  /** Mounts and waits for ready; returns the instance id, the wall time and the instance's own phase timings. */
  async mount(id: string, prio = 0) {
    const el = document.createElement("div");
    el.style.cssText = "width:300px;height:150px;display:inline-block";
    document.body.append(el);
    const t = performance.now();
    const inst = host.mount(id, el, { route: "/?prio=" + prio });
    await inst.ready;
    const ms = performance.now() - t;
    instances.set(inst.id, inst);
    return { instanceId: inst.id, ms: Math.round(ms * 10) / 10, timings: inst.timings };
  },
  async terminate(instanceId: string) {
    await instances.get(instanceId)?.terminate();
    instances.delete(instanceId);
  },
  async terminateAll() {
    for (const id of [...instances.keys()]) await api.terminate(id);
  },
  call(instanceId: string, method: string, ...args: unknown[]) {
    return instances.get(instanceId)!.with({ timeoutMs: 600_000 }).call(method, ...args);
  },
  async rttToApp(instanceId: string, n: number) {
    const inst = instances.get(instanceId)!;
    const out: number[] = [];
    for (let i = 0; i < 20; i++) await inst.call("bench.echo", 1);
    for (let i = 0; i < n; i++) {
      const t = performance.now();
      await inst.call("bench.echo", 1);
      out.push(performance.now() - t);
    }
    return out;
  },
  /** A 50 ms busy loop every 100 ms on the host's main thread, or none. */
  longTasks(on: boolean) {
    if (longTimer) clearInterval(longTimer);
    longTimer = on
      ? setInterval(() => {
          const end = performance.now() + 50;
          while (performance.now() < end) {
            // busy
          }
        }, 100)
      : null;
  },
  async chain(n: number) {
    const samples: number[] = [];
    for (let i = 0; i < 5; i++) await host.emit("bench.chain", { n: 0 }, { await: true });
    let last = 0;
    for (let i = 0; i < n; i++) {
      const t = performance.now();
      const r = await host.emit("bench.chain", { n: 0 }, { await: true });
      samples.push(performance.now() - t);
      last = (r.payload as { n: number }).n;
    }
    return { samples, segments: last };
  },
  async ticks(n: number) {
    const t = performance.now();
    for (let i = 0; i < n; i++) host.emit("bench.tick", { i });
    return performance.now() - t;
  },
  /** Ticks each app has counted (without resetting them). */
  peekTicks() {
    return Promise.all([...instances.values()].map((i) => i.call("bench.peekTicks") as Promise<{ ticks: number; ms: number }>));
  },
  memory() {
    const m = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    return m ? m.usedJSHeapSize : null;
  },
  transfer,
  diag: () => JSON.parse(JSON.stringify((host as unknown as { diagnostics(): unknown }).diagnostics())),
};

(globalThis as unknown as { bench: typeof api }).bench = api;
document.title = "bench ready";
