// A Graft host in Tauri: createHost with the graft:// runtime and storage on disk (@graftweb/host-tauri). Two apps
// from the app SDK the frontend ships at /__graft/sdk/: one keeps a run counter in its storage domain and exposes a
// method, the other calls that method through the host. The page reports to the Rust side and the window closes.
import { createHost } from "@graftweb/host";
import { tauriBackend, tauriRuntime } from "@graftweb/host-tauri";

const out = document.getElementById("out")!;
const invoke = (globalThis as unknown as { __TAURI_INTERNALS__: { invoke(c: string, a?: unknown): Promise<unknown> } }).__TAURI_INTERNALS__.invoke;
const report = (r: unknown) => {
  out.textContent = JSON.stringify(r, null, 2);
  return invoke("report", { json: JSON.stringify(r) });
};

const app = (id: string, script: string) => ({
  "graft.json": JSON.stringify({ graft: 1, id, version: "1.0.0", exports: { methods: ["counter.runs"] } }),
  "index.html": '<!doctype html><meta charset="utf-8"><title>' + id + '</title><p id="out">…</p>' +
    '<script type="module">import { connect } from "/__graft/sdk/app.js";\n' + script + "</script>",
});

async function main() {
  const host = await createHost({
    name: "Graft on Tauri",
    runtime: { origin: "graft://{app}", provider: tauriRuntime() },
    storage: await tauriBackend(),
  });
  host.expose("demo.hello", (name: string, ctx: { caller: { kind: string; appId?: string } }) => "hello " + name + " from " + ctx.caller.appId);

  await host.apps.install({ files: app("dev.graft.example.counter", [
    "const app = await connect();",
    "const file = (await app.storage.app()).file('runs.txt');",
    "const runs = (await file.exists() ? Number(await file.readText()) : 0) + 1;",
    "await file.writeText(String(runs));",
    "// Larger than what the tree keeps inline in IndexedDB: its contents go to the plugin's object store on disk.",
    "await (await app.storage.app()).file('big.bin').write(new Uint8Array(100000).fill(runs));",
    "app.expose('counter.runs', () => runs, { allow: '*' });",
    "document.getElementById('out').textContent = await app.call('host', 'demo.hello', 'counter') + ' · run ' + runs;",
    "app.ready();",
  ].join("\n")) });
  await host.apps.install({ files: app("dev.graft.example.caller", [
    "const app = await connect();",
    "app.expose('caller.ask', () => app.call('dev.graft.example.counter', 'counter.runs'));",
    "document.getElementById('out').textContent = location.origin;",
    "app.ready();",
  ].join("\n")) });

  const box = document.getElementById("apps")!;
  const el = () => box.appendChild(document.createElement("div"));
  const counter = host.mount("dev.graft.example.counter", el());
  const caller = host.mount("dev.graft.example.caller", el());
  await Promise.all([counter.ready, caller.ready]);
  const runs = await counter.call("counter.runs");
  const viaHost = await caller.call("caller.ask");
  const objects = ((await invoke("plugin:graft|obj_list")) as string[]).length;
  const frames = [...document.querySelectorAll("iframe")].map((f) => f.src);
  const origins = frames.map((s) => new URL(s).protocol + "//" + new URL(s).host);
  const checks = {
    graftOrigins: origins.length === 2 && origins.every((o) => o.startsWith("graft://")) && origins[0] !== origins[1],
    ready: counter.state === "ready" && caller.state === "ready",
    appToAppThroughHost: viaHost === runs,
    storageKept: typeof runs === "number" && runs >= 1,
    contentsOnDisk: objects >= 1,
  };
  await report({ runs, viaHost, objects, origins, checks, ok: Object.values(checks).every(Boolean) });
}

main().catch((e) => report({ ok: false, error: String(e?.stack ?? e) }));
setTimeout(() => report({ ok: false, timeout: true }), 20_000);
