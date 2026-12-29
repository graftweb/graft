// The graft harness's feature page (graft/server.mjs serves it under /f/...): a host the tests drive through
// window.rbf to install test apps (with manifest and file changes), mount them bound by path or by query parameter
// or isolated, and hibernate, resume, reload and release them. Each instance's frame sits in #c-<n>.
import { createHost } from "../../../host/src/index.js";
import type { AppInstance, BindOptions } from "../../../host/src/index.js";

type Err = { code?: string; message?: string; detail?: unknown };
const err = (e: unknown) => ({ code: (e as Err).code ?? "", message: (e as Err).message ?? String(e), detail: (e as Err).detail ?? null });
const options = JSON.parse(localStorage.getItem("rb-options") ?? "{}") as { readyTimeoutMs?: number; enforceCsp?: boolean };

const host = await createHost({
  name: "route binding features",
  runtime: { origin: location.protocol + "//{app}." + location.host },
  storage: "memory",
  debug: true,
  policy: { readyTimeoutMs: options.readyTimeoutMs ?? 15_000, enforceCsp: options.enforceCsp ?? true },
});
const instances: AppInstance[] = [];
const errors: string[] = [];
addEventListener("unhandledrejection", (e) => errors.push(String((e.reason as Error)?.message ?? e.reason)));

interface InstallOptions {
  /** The installed app's id suffix, so that one package can be installed as several apps. */
  as?: string;
  /** Merged into the manifest (routing, routes, csp, ...). */
  manifest?: Record<string, unknown>;
  /** Files to add or replace, as text. */
  files?: Record<string, string>;
  /** Have the HTML files connect through the App SDK too (the test apps carry none). */
  sdk?: boolean;
}

const api = {
  async install(name: string, o: InstallOptions = {}) {
    const q = o.sdk === true ? "?sdk=1" : "";
    const pkg = (await (await fetch("/rb/pkg/" + name + "/" + q)).json()) as { manifest: Record<string, unknown>; files: string[] };
    const manifest = { ...pkg.manifest, ...(o.as ? { id: pkg.manifest.id + "." + o.as } : {}), ...o.manifest };
    const files: Record<string, string | Uint8Array> = {};
    await Promise.all(pkg.files.map(async (p) => {
      files[p.slice(1)] = new Uint8Array(await (await fetch("/rb/pkg/" + name + p.split("/").map(encodeURIComponent).join("/") + q)).arrayBuffer());
    }));
    Object.assign(files, o.files ?? {}, { "graft.json": JSON.stringify(manifest) });
    const app = await host.apps.install({ files });
    return app.appId;
  },
  /** Mounts; resolves when the instance is ready, or with the error it failed with. */
  async mount(appId: string, o: { bind?: BindOptions; history?: "isolated"; keepAlive?: boolean; route?: string } = {}) {
    const n = instances.length;
    const el = document.createElement("div");
    el.id = "c-" + n;
    document.body.append(el);
    try {
      const inst = host.mount(appId, el, o as never);
      instances.push(inst);
      await inst.ready;
      return { n, state: inst.state };
    } catch (e) {
      return { n, error: err(e) };
    }
  },
  /** host.bindings.bind on a mounted instance. */
  bind(n: number, o: BindOptions) {
    try {
      const b = host.bindings.bind(instances[n]!, o);
      return { key: b.key };
    } catch (e) {
      return { error: err(e) };
    }
  },
  release(n: number) { instances[n]!.binding?.release(); },
  binding(n: number) {
    const b = instances[n]!.binding;
    return b ? { key: b.key, mode: b.mode, route: b.route } : null;
  },
  route: (n: number) => instances[n]!.route,
  title: (n: number) => instances[n]!.title,
  state: (n: number) => instances[n]!.state,
  async hibernate(n: number) { await instances[n]!.hibernate(); return instances[n]!.state; },
  async resume(n: number) { await instances[n]!.resume(); await instances[n]!.ready; return instances[n]!.state; },
  async reload(n: number) { await instances[n]!.reload(); await instances[n]!.ready; return instances[n]!.state; },
  async navigate(n: number, route: string) { await instances[n]!.navigate(route); },
  diagnostics: () => (host.diagnostics() as unknown as { bindings: unknown }).bindings,
  errors: () => errors,
};
(globalThis as unknown as { rbf: typeof api }).rbf = api;
document.title = "ready";
