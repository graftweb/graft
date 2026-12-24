// The full-stack host page of the end-to-end tests: the host SDK as an application uses it (createHost), driven by
// Playwright through window.fullTest.
import { createHost } from "../../host/src/index.js";
import type { AppInstance } from "../../host/src/index.js";

const params = new URLSearchParams(location.search);
const host = await createHost({
  name: "e2e host",
  // ?runtime=<origin template> runs against another runtime origin, such as a deployed one.
  runtime: { origin: params.get("runtime") ?? location.protocol + "//{app}." + location.host },
  storage: "memory",
  debug: true,
  // ?enforceCsp=0 leaves the app's CSP to its service worker alone.
  policy: { enforceCsp: params.get("enforceCsp") !== "0", readyTimeoutMs: Number(params.get("readyTimeoutMs") ?? 15_000) },
});

const calls: string[] = [];
host.expose("e2e.greet", (name: string, ctx: { caller: { kind: string; appId?: string } }) => {
  calls.push("greet " + name + " from " + (ctx.caller.appId ?? ctx.caller.kind));
  return "hello " + name;
});

const instances = new Map<string, AppInstance>();
const states: string[] = [];
host.onLifecycle("instance", (e) => states.push(e.instance.appId + " " + e.prev + "→" + e.state));

const api = {
  async install(files: Record<string, string>) {
    const a = await host.apps.install({ files });
    return { appId: a.appId, version: a.activeVersion };
  },
  async mount(appId: string, opts: { route?: string } = {}) {
    const el = document.createElement("div");
    document.body.append(el);
    const inst = host.mount(appId, el, opts);
    instances.set(inst.id, inst);
    await inst.ready;
    const frame = el.querySelector("iframe")!;
    frame.id = "f-" + inst.id;
    return { id: inst.id, frameId: frame.id, state: inst.state };
  },
  call(id: string, method: string, ...args: unknown[]) {
    return instances.get(id)!.call(method, ...args);
  },
  async hibernate(id: string) { await instances.get(id)!.hibernate(); return instances.get(id)!.state; },
  async resume(id: string) {
    const inst = instances.get(id)!;
    await inst.resume();
    await inst.ready;
    const frame = document.querySelector('iframe[name="graft:' + inst.appId + '"]') as HTMLIFrameElement | null;
    if (frame) frame.id = "f-" + inst.id;
    return { state: inst.state, src: (inst.frame as HTMLIFrameElement | null)?.src ?? frame?.src ?? "" };
  },
  state() { return { calls, states }; },
};
(globalThis as unknown as { fullTest: typeof api }).fullTest = api;
document.title = "ready";
