// The graft harness's host page (graft/server.mjs serves it under /h/<app>/...): the host SDK as an application uses
// it. It installs the test app <app> and mounts it bound to the host path /h/<app>, so the host URL /h/<app>/x is the
// app route /x. The harness's options are in the host origin's localStorage ("rb-options", JSON), not in the URL:
//   sdk: false        the app's documents do not load the App SDK (by default each connects and calls ready())
//   fallback          bind.fallback ("mirror" or "refuse")
import { createHost } from "../../../host/src/index.js";

const name = location.pathname.split("/")[2]!;
const options = JSON.parse(localStorage.getItem("rb-options") ?? "{}") as { sdk?: boolean; fallback?: "mirror" | "refuse" };
const host = await createHost({
  name: "route binding e2e",
  runtime: { origin: location.protocol + "//{app}." + location.host },
  storage: "memory",
  debug: true,
});
const q = options.sdk === false ? "?sdk=0" : "";
const pkg = (await (await fetch("/rb/pkg/" + name + "/" + q)).json()) as { manifest: object; files: string[] };
const files: Record<string, string | Uint8Array> = { "graft.json": JSON.stringify(pkg.manifest) };
await Promise.all(pkg.files.map(async (p) => {
  files[p.slice(1)] = new Uint8Array(await (await fetch("/rb/pkg/" + name + p.split("/").map(encodeURIComponent).join("/") + q)).arrayBuffer());
}));
const app = await host.apps.install({ files });
const inst = host.mount(app.appId, document.getElementById("slot")!, {
  bind: { path: "/h/" + name, ...(options.fallback ? { fallback: options.fallback } : {}) },
});
(globalThis as unknown as { rbHost: unknown }).rbHost = { host, inst, diagnostics: () => host.diagnostics() };
await inst.ready;
document.title = "bound";
