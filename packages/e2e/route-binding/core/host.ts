// The binding core harness's host page (core/server.mjs serves it for every path under /c/). Its mounts are in the
// host origin's localStorage ("core-options", JSON), so that the host URL is the bound one:
//   { policy?, mounts: [{ app: "probe" | "mpa", id?, version?, sdk?, bind?, history?, route?, keepAlive? }] }
// Each mount gets a slot <div id="slot-<i>">. window.core has the host, the instances, and helpers for the tests.
import { createHost, type AppInstance, type BindOptions, type HostPolicy } from "../../../host/src/index.js";

interface Mount {
  app: string;
  id?: string;
  version?: string;
  sdk?: boolean;
  bind?: BindOptions;
  history?: "isolated";
  route?: string;
  keepAlive?: boolean;
}
const options = JSON.parse(localStorage.getItem("core-options") ?? "{}") as { policy?: HostPolicy; mounts?: Mount[] };
const host = await createHost({
  name: "binding core e2e",
  runtime: { origin: location.protocol + "//{app}." + location.host },
  storage: "memory",
  debug: true,
  ...(options.policy ? { policy: options.policy } : {}),
});

async function install(m: Mount, version = m.version ?? "1.0.0") {
  const q = "?v=" + encodeURIComponent(version) + (m.id ? "&id=" + encodeURIComponent(m.id) : "") + (m.sdk ? "&sdk=1" : "");
  const pkg = (await (await fetch("/core/pkg/" + m.app + "/" + q)).json()) as { manifest: object; files: string[] };
  const files: Record<string, string | Uint8Array> = { "graft.json": JSON.stringify(pkg.manifest) };
  await Promise.all(pkg.files.map(async (f) => {
    files[f] = new Uint8Array(await (await fetch("/core/pkg/" + m.app + "/" + f + q)).arrayBuffer());
  }));
  return host.apps.install({ files });
}

const mounts = options.mounts ?? [];
const insts: AppInstance[] = [];
const errors: string[] = [];
for (const [i, m] of mounts.entries()) {
  const app = await install(m);
  const slot = document.createElement("div");
  slot.id = "slot-" + i;
  document.getElementById("slots")!.appendChild(slot);
  const inst = host.mount(app.appId, slot, {
    ...(m.bind ? { bind: m.bind } : {}),
    ...(m.history ? { history: m.history } : {}),
    ...(m.route ? { route: m.route } : {}),
    ...(m.keepAlive ? { keepAlive: true } : {}),
  });
  inst.ready.catch((e: unknown) => errors.push(String((e as Error)?.message ?? e)));
  insts.push(inst);
}

const core = {
  host,
  insts,
  errors,
  ready: false,
  install: (i: number, version: string) => install(mounts[i]!, version),
  diagnostics: () => JSON.parse(JSON.stringify(host.diagnostics().bindings)),
  /** Graft's object in the current entry, as the host's history holds it. */
  entry: () => JSON.parse(JSON.stringify((history.state as { graft?: unknown } | null)?.graft ?? null)),
};
(globalThis as unknown as { core: typeof core }).core = core;
await Promise.allSettled(insts.map((i) => i.ready));
core.ready = true;
document.title = "ready";
