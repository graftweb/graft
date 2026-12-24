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
  // ?watchdogMs=&watchdogAction= set policy.watchdog. ?tabMode=all lets host.openTab open any app.
  policy: {
    tabMode: params.get("tabMode") === "all" ? "all" : "off",
    enforceCsp: params.get("enforceCsp") !== "0",
    readyTimeoutMs: Number(params.get("readyTimeoutMs") ?? 15_000),
    watchdog: { timeoutMs: Number(params.get("watchdogMs") ?? 10_000), action: params.get("watchdogAction") === "terminate" ? "terminate" : "report" },
  },
});

const calls: string[] = [];
const outcomes: string[] = [];
host.expose("e2e.greet", (name: string, ctx: { caller: { kind: string; appId?: string } }) => {
  calls.push("greet " + name + " from " + (ctx.caller.appId ?? ctx.caller.kind));
  return "hello " + name;
});

const instances = new Map<string, AppInstance>();
type Settled = { id: string; state: string; code: string; reason: string };
let tab: Promise<Settled> | undefined;
const settled = (inst: AppInstance): Promise<Settled> =>
  inst.ready.then(
    () => ({ id: inst.id, state: inst.state, code: "", reason: "" }),
    (e: { code?: string; detail?: { reason?: string } }) => ({ id: inst.id, state: inst.state, code: e.code ?? String(e), reason: e.detail?.reason ?? "" }),
  );
const states: string[] = [];
host.onLifecycle("instance", (e) => states.push(e.instance.appId + " " + e.prev + "→" + e.state));
const watchdog: string[] = [];
host.onLifecycle("unresponsive", (e) => watchdog.push(e.instance.appId + " unresponsive" + (e.terminated ? " terminated" : "")));
host.onLifecycle("responsive", (e) => watchdog.push(e.instance.appId + " responsive"));
// The longest pause of this page's own timers: whether an app's busy loop froze the host page too (a shared process).
let beat = performance.now();
let longestPause = 0;
setInterval(() => {
  const now = performance.now();
  longestPause = Math.max(longestPause, now - beat);
  beat = now;
}, 50);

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
  /** Like mount, but reports how the boot ended instead of throwing. */
  async tryMount(appId: string) {
    const el = document.createElement("div");
    document.body.append(el);
    const inst = host.mount(appId, el);
    instances.set(inst.id, inst);
    return settled(inst);
  },
  checkRuntime: () => host.checkRuntime(),
  /** A button that opens the app in a tab: host.openTab needs the user's click. */
  armTab(appId: string) {
    const b = document.createElement("button");
    b.id = "open-tab";
    b.textContent = "Open in a new tab";
    b.onclick = () => {
      try {
        const inst = host.openTab(appId, { guard: true });
        instances.set(inst.id, inst);
        tab = settled(inst);
      } catch (e) {
        const err = e as { code?: string; detail?: { reason?: string } };
        tab = Promise.resolve({ id: "", state: "", code: err.code ?? String(e), reason: err.detail?.reason ?? "" });
      }
    };
    document.body.append(b);
  },
  tab: () => tab,
  call(id: string, method: string, ...args: unknown[]) {
    return instances.get(id)!.call(method, ...args);
  },
  /** Starts a call without waiting for it; its outcome lands in state().outcomes. */
  start(id: string, method: string, ...args: unknown[]) {
    instances.get(id)!.call(method, ...args).then((v) => outcomes.push(method + " " + JSON.stringify(v)), (e) => outcomes.push(method + " " + e.code));
  },
  instanceState(id: string) {
    const inst = instances.get(id)!;
    return { state: inst.state, unresponsive: inst.unresponsive, frame: !!inst.frame };
  },
  async terminate(id: string) { await instances.get(id)!.terminate(); },
  resetPause() { longestPause = 0; },
  async hibernate(id: string) { await instances.get(id)!.hibernate(); return instances.get(id)!.state; },
  async resume(id: string) {
    const inst = instances.get(id)!;
    await inst.resume();
    await inst.ready;
    const frame = document.querySelector('iframe[name="graft:' + inst.appId + '"]') as HTMLIFrameElement | null;
    if (frame) frame.id = "f-" + inst.id;
    return { state: inst.state, src: (inst.frame as HTMLIFrameElement | null)?.src ?? frame?.src ?? "" };
  },
  state() { return { calls, states, watchdog, outcomes, longestPause }; },
};
(globalThis as unknown as { fullTest: typeof api }).fullTest = api;
document.title = "ready";
