import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  GraftError,
  type AttachedInstance,
  type ChannelEvent,
  type Dom,
  type EmitResult,
  type FrameLike,
  type HostEmitOptions,
  type InstalledApp,

  type CallContext,
  type MethodImpl,
  type Registry,
  type RegistryEvent,
  type Router,
  type RouterOptions,
  type Runtime, type HostStorage, type TabLike } from "../src/deps.js";
import { createHostWith, type GraftHost } from "../src/host.js";
import { defineContract, method } from "@graftweb/protocol";

class FakeFrame implements FrameLike {
  /** As in a browser: an iframe has a window only once it is in the document. */
  contentWindow: unknown = null;
  container: unknown = null;
  constructor(readonly src: string) {}
}

class FakeRouter implements Router {
  opts!: RouterOptions;
  methods = new Map<string, MethodImpl>();
  attached = new Map<string, AttachedInstance>();
  detached: string[] = [];
  listeners = new Map<string, Set<(e: ChannelEvent) => void>>();
  emitted: { name: string; payload: unknown; opts: HostEmitOptions | undefined }[] = [];
  calls: { target: unknown; method: string; args: unknown[] }[] = [];
  /** Answers for awaitable events, by name. */
  answers = new Map<string, (payload: unknown, opts?: HostEmitOptions) => EmitResult>();

  attach(inst: AttachedInstance) {
    this.attached.set(inst.instanceId, inst);
  }
  detach(id: string) {
    this.attached.delete(id);
    this.detached.push(id);
  }
  onChannel(id: string, fn: (e: ChannelEvent) => void) {
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    set.add(fn);
    return () => set.delete(fn);
  }
  channel(id: string, e: ChannelEvent) {
    for (const fn of this.listeners.get(id) ?? []) fn(e);
  }
  expose(name: string, fn: MethodImpl) {
    this.methods.set(name, fn);
    return () => this.methods.delete(name);
  }
  async call(target: unknown, method: string, args: unknown[]) {
    this.calls.push({ target, method, args });
    return "ok:" + method;
  }
  emit(name: string, payload: unknown, opts?: HostEmitOptions): Promise<EmitResult> | void {
    this.emitted.push({ name, payload, opts });
    if (!opts?.await) return;
    const answer = this.answers.get(name);
    return Promise.resolve(answer ? answer(payload, opts) : { cancelled: false, payload, errors: [] });
  }
  on() {
    const off = Object.assign(() => {}, { subscribed: Promise.resolve(), onRevoked() {} });
    return off;
  }
  defined = new Map<string, unknown>();
  defineEvent(name: string, d: unknown) {
    this.defined.set(name, d);
  }
  stats() {
    return { channels: this.attached.size, pendingCalls: 0, oldestPendingMs: 0, subscriptions: 0, messagesPerSecond: 0, bytesPerSecond: 0 };
  }
  describe() {
    return { for: { kind: "host" as const }, host: { methods: [...this.methods.keys()].map((name) => ({ name })), events: [] }, apps: [], contracts: [] };
  }
  publishContract() {
    return () => {};
  }
  dispose() {}

  /** The app SDK of an instance calls a host built-in. */
  builtin(name: string, instanceId: string, ...args: unknown[]) {
    const inst = this.attached.get(instanceId);
    const ctx: CallContext = {
      caller: { kind: "app", appId: inst?.appId ?? "?", instanceId },
      signal: new AbortController().signal,
      deadline: 0,
    };
    return this.methods.get(name)!(...args, ctx);
  }
  /** Load the app document and declare it ready. */
  boot(id: string) {
    this.channel(id, { type: "connected", instanceId: id, role: "app", docSeq: 1 });
    this.channel(id, { type: "ready", instanceId: id, docSeq: 1 });
  }
}

function app(id: string, manifest: Record<string, unknown> = {}, version = "1.0.0"): InstalledApp {
  return {
    appId: id,
    name: id,
    activeVersion: version,
    manifest: { id, name: id, version, ...manifest } as unknown as InstalledApp["manifest"],
    contentHash: "h-" + id + "-" + version,
    installedAt: 0,
    size: 1,
  };
}

class FakeRegistry implements Partial<Registry> {
  apps = new Map<string, InstalledApp>();
  subs = new Set<(e: RegistryEvent) => void>();
  async list() {
    return [...this.apps.values()];
  }
  async get(id: string) {
    return this.apps.get(id);
  }
  subscribe(fn: (e: RegistryEvent) => void) {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }
  fire(e: RegistryEvent) {
    if (e.type !== "uninstalled") this.apps.set(e.app.appId, e.app);
    for (const fn of this.subs) fn(e);
  }
}

class FakeTab implements TabLike {
  window = {};
  closed = false;
  src = "";
  focused = 0;
  navigate(src: string) {
    this.src = src;
  }
  focus() {
    this.focused++;
  }
  close() {
    this.closed = true;
  }
}

let now = 0;
function fakeDom(visible = new Set<FrameLike>()): Dom & { frames: FakeFrame[]; movable: boolean; tabs: FakeTab[]; blockPopups: boolean; coop: boolean; guards: number } {
  const d = {
    frames: [] as FakeFrame[],
    movable: false,
    tabs: [] as FakeTab[],
    blockPopups: false,
    coop: false,
    guards: 0,
    openTab(o: { guard?: boolean }) {
      if (d.blockPopups) return null;
      if (o.guard) d.guards++;
      const t = new FakeTab();
      d.tabs.push(t);
      return t;
    },
    openerBlocked: async () => d.coop,
    createFrame(plan: { src: string }) {
      const f = new FakeFrame(plan.src);
      d.frames.push(f);
      return f;
    },
    place(frame: FrameLike, container: unknown) {
      (frame as FakeFrame).container = container;
      (frame as FakeFrame).contentWindow ??= {};
    },
    move(frame: FrameLike, container: unknown) {
      if (!d.movable) return false;
      (frame as FakeFrame).container = container;
      return true;
    },
    remove(frame: FrameLike) {
      d.frames = d.frames.filter((f) => f !== frame);
    },
    isVisible: (frame: FrameLike) => visible.has(frame),
    now: () => now,
    deviceMemory: () => 8,
  };
  return d;
}

const runtime: Runtime = {
  async plan(a, o) {
    return {
      src: "https://" + a.appId + ".run.test" + o.route,
      origin: "https://" + a.appId + ".run.test",
      sandbox: "allow-scripts allow-same-origin",
      allow: "",
      name: "graft:" + o.instanceId,
      direct: true,
    };
  },
  prewarm: vi.fn(async () => {}),
};

const silent = { debug() {}, info() {}, warn() {}, error() {} };

async function setup(apps: InstalledApp[], policy = {}) {
  const router = new FakeRouter();
  const registry = new FakeRegistry();
  for (const a of apps) registry.apps.set(a.appId, a);
  const dom = fakeDom();
  const host = await createHostWith(
    { runtime: { origin: "https://{app}.run.test" }, name: "Test ERP", policy, logger: silent },
    {
      router: (o) => {
        router.opts = o;
        return router;
      },
      registry: registry as unknown as Registry,
      runtime,
      storage: { usage: async () => ({}) } as unknown as HostStorage,
      dom,
    },
  );
  return { host, router, registry, dom };
}

/** Let pending promise jobs (getApp, plan) run. */
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  now = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("instance lifecycle", () => {
  test("loading → booting → ready, with context from the host", async () => {
    const { host, router } = await setup([app("com.acme.report")]);
    const states: string[] = [];
    const inst = host.mount("com.acme.report", "box", { params: { orderId: "42" }, route: "/orders/42" });
    inst.on("state", (s) => states.push(s));
    expect(inst.state).toBe("loading");
    await settle();
    expect(router.attached.get(inst.id)?.origin).toBe("https://com.acme.report.run.test");
    expect(router.attached.get(inst.id)?.window).toBe(inst.frame!.contentWindow);
    expect(router.attached.get(inst.id)?.window).not.toBeNull();
    router.channel(inst.id, { type: "connected", instanceId: inst.id, role: "loader", docSeq: 1 });
    router.channel(inst.id, { type: "connected", instanceId: inst.id, role: "app", docSeq: 2 });
    expect(inst.state).toBe("booting");
    const ctx = router.attached.get(inst.id)!.context!();
    expect(ctx).toMatchObject({ appId: "com.acme.report", instanceId: inst.id, version: "1.0.0", params: { orderId: "42" }, route: "/orders/42", host: { name: "Test ERP" } });
    router.channel(inst.id, { type: "ready", instanceId: inst.id, docSeq: 2 });
    await inst.ready;
    expect(inst.state).toBe("ready");
    expect(states).toEqual(["booting", "ready"]);
    expect(inst.timings.appReady).toBeGreaterThanOrEqual(0);
  });

  test("calls made before ready wait for it and target this instance", async () => {
    const { host, router } = await setup([app("a")]);
    const inst = host.mount("a", "box");
    const r = inst.call("report.render", "42");
    await settle();
    expect(router.calls).toHaveLength(0);
    router.boot(inst.id);
    await expect(r).resolves.toBe("ok:report.render");
    expect(router.calls[0]).toMatchObject({ target: { app: "a", instance: inst.id }, args: ["42"] });
    await inst.remote(defineContract("report", { methods: { render: method<(id: string) => string>() } })).render("1");
    expect(router.calls[1]?.method).toBe("report.render");
  });

  test("host.expose(contract) checks arguments against the contract's schemas", async () => {
    const { host, router } = await setup([]);
    const str = { "~standard": { version: 1 as const, vendor: "test", validate: (v: unknown) => (typeof v === "string" ? { value: v.trim() } : { issues: [{ message: "not a string" }] }) } };
    host.expose(defineContract("erp", { methods: { echo: method<(s: string) => string>({ args: [str] }) } }), { echo: (s: string) => s });
    const ctx = { caller: { kind: "host" as const }, signal: new AbortController().signal, deadline: Infinity };
    await expect(router.methods.get("erp.echo")!(" a ", ctx)).resolves.toBe("a");
    await expect(router.methods.get("erp.echo")!(1, ctx)).rejects.toMatchObject({ code: "E_SERIALIZE", detail: { issues: [{ at: "args[0]", message: "not a string" }] } });
  });

  test("an app that never calls ready() crashes after readyTimeoutMs", async () => {
    vi.useFakeTimers();
    const { host, router } = await setup([app("a")], { readyTimeoutMs: 1000 });
    const inst = host.mount("a", "box");
    await vi.advanceTimersByTimeAsync(0);
    router.channel(inst.id, { type: "connected", instanceId: inst.id, role: "app", docSeq: 1 });
    const failed = expect(inst.ready).rejects.toMatchObject({ code: "E_CRASHED" });
    await vi.advanceTimersByTimeAsync(1001);
    await failed;
    expect(inst.state).toBe("crashed");
    expect(router.detached).toContain(inst.id);
  });

  test("a frame that says nothing is loaded again once, within the same ready timeout", async () => {
    vi.useFakeTimers();
    const { host, router, dom } = await setup([app("a")], { readyTimeoutMs: 3000 });
    const inst = host.mount("a", "box");
    await vi.advanceTimersByTimeAsync(0);
    const first = dom.frames[0];
    await vi.advanceTimersByTimeAsync(1000);
    expect(dom.frames).toHaveLength(1);
    expect(dom.frames[0]).not.toBe(first);
    expect(inst.frame).toBe(dom.frames[0]);
    expect(dom.frames[0]!.container).toBe("box");
    expect(router.detached).toEqual([inst.id]);
    expect(router.attached.get(inst.id)?.window).toBe(dom.frames[0]!.contentWindow);
    // Once only: a second silent frame stays until the ready timeout, which the retry did not extend.
    await vi.advanceTimersByTimeAsync(1500);
    expect(dom.frames).toHaveLength(1);
    const failed = expect(inst.ready).rejects.toMatchObject({ code: "E_CRASHED" });
    await vi.advanceTimersByTimeAsync(501);
    await failed;
  });

  test("a frame whose loader or app said hello is not loaded again", async () => {
    vi.useFakeTimers();
    for (const role of ["loader", "app"] as const) {
      const { host, router, dom } = await setup([app("a")], { readyTimeoutMs: 3000 });
      const inst = host.mount("a", "box");
      await vi.advanceTimersByTimeAsync(0);
      const first = dom.frames[0];
      router.channel(inst.id, { type: "connected", instanceId: inst.id, role, docSeq: 1 });
      await vi.advanceTimersByTimeAsync(2000);
      expect(dom.frames).toEqual([first]);
      expect(router.detached).toEqual([]);
      router.boot(inst.id);
      await expect(inst.ready).resolves.toBeUndefined();
    }
  });

  test("hibernate saves the snapshot from onSuspend and resume hands it back", async () => {
    const { host, router, dom } = await setup([app("a")]);
    router.answers.set("graft.lifecycle.suspend", () => ({ cancelled: false, payload: { snapshot: { tab: 2 } }, errors: [] }));
    const inst = host.mount("a", "box");
    await settle();
    router.boot(inst.id);
    await inst.hibernate();
    expect(inst.state).toBe("hibernated");
    expect(inst.frame).toBeNull();
    expect(dom.frames).toHaveLength(0);
    expect(router.emitted.find((e) => e.name === "graft.lifecycle.suspend")?.opts).toMatchObject({ await: true, to: inst.id });
    await inst.resume();
    await settle();
    expect(inst.state).toBe("loading");
    router.boot(inst.id);
    await inst.ready;
    const resumed = router.emitted.find((e) => e.name === "graft.lifecycle.resume");
    expect(resumed).toMatchObject({ payload: { snapshot: { tab: 2 } }, opts: { to: inst.id } });
  });

  test("a call before ready is aborted by its signal, and an already aborted signal fails at once", async () => {
    const { host, router } = await setup([app("a")]);
    const inst = host.mount("a", "box");
    const ac = new AbortController();
    const pending = inst.with({ signal: ac.signal }).call("x.y");
    await settle();
    ac.abort();
    await expect(pending).rejects.toMatchObject({ code: "E_ABORTED" });
    await expect(inst.with({ signal: ac.signal }).call("x.y")).rejects.toMatchObject({ code: "E_ABORTED" });
    router.boot(inst.id);
    await inst.ready;
    expect(router.calls).toHaveLength(0);
  });

  test("a call to a hibernated instance wakes it", async () => {
    const { host, router } = await setup([app("a")]);
    const inst = host.mount("a", "box");
    await settle();
    router.boot(inst.id);
    await inst.hibernate();
    const r = inst.call("x.y");
    await settle();
    expect(inst.state).toBe("loading");
    router.boot(inst.id);
    await expect(r).resolves.toBe("ok:x.y");
  });

  test("terminate removes the frame and fails waiting calls", async () => {
    const { host, router, dom } = await setup([app("a")]);
    const inst = host.mount("a", "box");
    const pending = inst.call("x.y");
    await settle();
    await inst.terminate();
    await expect(pending).rejects.toMatchObject({ code: "E_TARGET_UNAVAILABLE" });
    expect(dom.frames).toHaveLength(0);
    expect(host.instances.has(inst.id)).toBe(false);
    expect(router.detached).toContain(inst.id);
  });

  test("moveTo keeps the frame when the DOM can move it, else reloads it there", async () => {
    const { host, router, dom } = await setup([app("a")]);
    const inst = host.mount("a", "box1");
    await settle();
    router.boot(inst.id);
    dom.movable = true;
    const frame = inst.frame;
    await inst.moveTo("box2");
    expect(inst.frame).toBe(frame);
    expect((frame as FakeFrame).container).toBe("box2");
    dom.movable = false;
    await inst.moveTo("box3");
    await settle();
    expect(inst.frame).not.toBe(frame);
    expect((inst.frame as FakeFrame).container).toBe("box3");
  });

  test("navigate: handled by the app, or a reload at the route", async () => {
    const { host, router } = await setup([app("a")]);
    const inst = host.mount("a", "box");
    await settle();
    router.boot(inst.id);
    router.answers.set("graft.lifecycle.navigate", (p) => ({ cancelled: false, payload: { ...(p as object), handled: true }, errors: [] }));
    await inst.navigate("/x");
    expect(inst.route).toBe("/x");
    expect(inst.state).toBe("ready");
    router.answers.delete("graft.lifecycle.navigate");
    await inst.navigate("/y");
    await settle();
    expect(inst.state).toBe("loading");
    expect((inst.frame as FakeFrame).src).toBe("https://a.run.test/y");
  });

  test("route, title, diagnostics and exit reported by the app", async () => {
    const { host, router } = await setup([app("a")]);
    const inst = host.mount("a", "box");
    await settle();
    router.boot(inst.id);
    const seen: unknown[] = [];
    inst.on("navigate", (r) => seen.push(["navigate", r]));
    inst.on("title", (t) => seen.push(["title", t]));
    inst.on("error", (e) => seen.push(["error", e.message]));
    router.builtin("graft.app.route", inst.id, "/orders");
    router.builtin("graft.app.title", inst.id, "Orders");
    router.builtin("graft.app.diag", inst.id, [{ kind: "error", message: "boom", time: 1 }]);
    router.channel(inst.id, { type: "diag", instanceId: inst.id, items: [{ kind: "error", message: "early", time: 0 }] });
    expect(seen).toEqual([["navigate", "/orders"], ["title", "Orders"], ["error", "boom"], ["error", "early"]]);
    router.builtin("graft.app.exit", inst.id);
    await settle();
    expect(inst.state).toBe("terminated");
  });
});

describe("host", () => {
  test("hibernates the least recently used background instance above maxLiveInstances", async () => {
    const { host, router } = await setup([app("a"), app("b"), app("c"), app("d")], { maxLiveInstances: 2 });
    now = 1;
    const a = host.mount("a", "box");
    now = 2;
    const b = host.mount("b", "box", { keepAlive: true });
    await settle();
    router.boot(a.id);
    router.boot(b.id);
    now = 3;
    const c = host.mount("c", "box");
    await settle();
    expect(a.state).toBe("hibernated");
    expect(b.state).toBe("ready");
    expect(c.state).toBe("loading");
  });

  test("single-instance apps: reuse by default, or reject", async () => {
    const solo = app("solo", { instances: { multiple: false } });
    const { host } = await setup([solo]);
    const first = host.mount("solo", "box");
    expect(host.mount("solo", "box")).toBe(first);
    const strict = await setup([solo], { singleInstance: "reject" });
    strict.host.mount("solo", "box");
    expect(() => strict.host.mount("solo", "box")).toThrowError(expect.objectContaining({ code: "E_SINGLE_INSTANCE" }));
  });

  test("onDemand starts on-demand apps and wakes hibernated ones", async () => {
    const { host, router } = await setup([app("svc", { activation: "on-demand" }), app("ui")]);
    const started = router.opts.onDemand("svc");
    await settle();
    const svc = [...host.instances.values()].find((i) => i.appId === "svc")!;
    expect(svc.frame).not.toBeNull();
    router.boot(svc.id);
    await expect(started).resolves.toBe(true);
    await expect(router.opts.onDemand("ui")).resolves.toBe(false);
    await svc.hibernate();
    const woken = router.opts.onDemand("svc", svc.id);
    await settle();
    router.boot(svc.id);
    await expect(woken).resolves.toBe(true);
  });

  test("an update with mode reload notifies the instance, then reloads it at the new version", async () => {
    const { host, router, registry } = await setup([app("a", { update: "reload" })]);
    const inst = host.mount("a", "box");
    await settle();
    router.boot(inst.id);
    const updated: string[] = [];
    host.onLifecycle("updated", (e) => updated.push(e.app.activeVersion));
    registry.fire({ type: "updated", app: app("a", { update: "reload" }, "1.1.0"), previousVersion: "1.0.0" });
    await settle();
    await settle();
    expect(updated).toEqual(["1.1.0"]);
    expect(router.emitted.find((e) => e.name === "graft.lifecycle.update")).toMatchObject({ payload: { version: "1.1.0" }, opts: { cancelable: true, to: inst.id } });
    expect(inst.state).toBe("loading");
    expect(inst.version).toBe("1.1.0");
  });

  test("a cancelled update notice does not reload", async () => {
    const { host, router, registry } = await setup([app("a", { update: "reload" })]);
    router.answers.set("graft.lifecycle.update", (p) => ({ cancelled: true, payload: p, by: { kind: "host" }, errors: [] }));
    const inst = host.mount("a", "box");
    await settle();
    router.boot(inst.id);
    registry.fire({ type: "updated", app: app("a", { update: "reload" }, "1.1.0"), previousVersion: "1.0.0" });
    await settle();
    expect(inst.state).toBe("ready");
  });

  test("a host event listed in wakeOn wakes the hibernated instance before delivery", async () => {
    const { host, router } = await setup([app("a", { wakeOn: ["erp.orderChanged"] })]);
    const inst = host.mount("a", "box");
    await settle();
    router.boot(inst.id);
    await inst.hibernate();
    host.emit("erp.orderChanged", { id: "1" });
    await settle();
    expect(router.emitted.some((e) => e.name === "erp.orderChanged")).toBe(false);
    router.boot(inst.id);
    await settle();
    expect(router.emitted.some((e) => e.name === "erp.orderChanged")).toBe(true);
  });

  test("declareEvent sets who may subscribe to a host event", async () => {
    const { host, router } = await setup([]);
    host.declareEvent("erp.beforeDelete", { allow: ["com.acme.*"], await: true, cancelable: true });
    expect(router.defined.get("erp.beforeDelete")).toEqual({ allow: ["com.acme.*"], await: true, cancelable: true });
  });

  test("expose with a contract registers namespaced methods", async () => {
    const { host, router } = await setup([]);
    const Erp = defineContract("erp", { methods: { getOrder: method<(id: string) => number>(), listOrders: method<() => number[]>() } });
    const off = host.expose(Erp, { getOrder: () => 1, listOrders: () => [] });
    expect(router.methods.has("erp.getOrder") && router.methods.has("erp.listOrders")).toBe(true);
    off();
    expect(router.methods.has("erp.getOrder")).toBe(false);
  });

  test("prefetchOnly parks a hibernated instance and prewarms the app", async () => {
    const { host } = await setup([app("a")]);
    const inst = host.mount("a", "box", { prefetchOnly: true });
    await settle();
    expect(inst.state).toBe("hibernated");
    expect(runtime.prewarm).toHaveBeenCalled();
    await inst.resume();
    expect(inst.state).toBe("loading");
  });

  test("an unknown app crashes the instance with E_NOT_FOUND_APP", async () => {
    const { host } = await setup([]);
    const inst = host.mount("nope", "box");
    await expect(inst.ready).rejects.toMatchObject({ code: "E_NOT_FOUND_APP" });
    expect(inst.state).toBe("crashed");
  });

  test("built-ins refuse callers that are not instances of this host", async () => {
    const { router } = await setup([]);
    expect(() => router.builtin("graft.app.title", "ghost", "x")).toThrowError(GraftError);
  });

  test("diagnostics and dispose", async () => {
    const { host, router } = await setup([app("a")]);
    const inst = host.mount("a", "box");
    await settle();
    router.boot(inst.id);
    expect(host.diagnostics().instances[0]).toMatchObject({ id: inst.id, appId: "a", state: "ready" });
    await host.dispose();
    expect(inst.state).toBe("terminated");
    expect(() => host.mount("a", "box")).toThrowError(expect.objectContaining({ code: "E_TARGET_UNAVAILABLE" }));
  });
});

describe("watchdog", () => {
  test("reports an unresponsive instance and leaves it running by default", async () => {
    const { host, router } = await setup([app("a")]);
    expect(router.opts.watchdogMs).toBe(10_000);
    const inst = host.mount("a", "box");
    await settle();
    router.boot(inst.id);
    const seen: string[] = [];
    inst.on("unresponsive", (e) => seen.push("unresponsive " + e.silentMs));
    inst.on("responsive", (e) => seen.push("responsive " + e.silentMs));
    host.onLifecycle("unresponsive", (e) => seen.push("host unresponsive " + e.instance.id + " " + e.terminated));
    host.onLifecycle("responsive", (e) => seen.push("host responsive " + e.silentMs));
    router.channel(inst.id, { type: "unresponsive", instanceId: inst.id, silentMs: 12_000 });
    router.channel(inst.id, { type: "unresponsive", instanceId: inst.id, silentMs: 13_000 });
    expect(inst.unresponsive).toBe(true);
    expect(inst.state).toBe("ready");
    expect(host.diagnostics().instances[0]).toMatchObject({ id: inst.id, unresponsive: true });
    router.channel(inst.id, { type: "responsive", instanceId: inst.id, silentMs: 20_000 });
    expect(inst.unresponsive).toBe(false);
    expect(seen).toEqual(["host unresponsive " + inst.id + " false", "unresponsive 12000", "host responsive 20000", "responsive 20000"]);
  });

  test('action "terminate" terminates it', async () => {
    const { host, router, dom } = await setup([app("a")], { watchdog: { timeoutMs: 5_000, action: "terminate" } });
    expect(router.opts.watchdogMs).toBe(5_000);
    const inst = host.mount("a", "box");
    await settle();
    router.boot(inst.id);
    const seen: unknown[] = [];
    host.onLifecycle("unresponsive", (e) => seen.push(e.terminated));
    router.channel(inst.id, { type: "unresponsive", instanceId: inst.id, silentMs: 6_000 });
    await settle();
    expect(seen).toEqual([true]);
    expect(inst.state).toBe("terminated");
    expect(dom.frames).toHaveLength(0);
    expect(host.instances.has(inst.id)).toBe(false);
  });

  test("a new document starts out responsive", async () => {
    const { host, router } = await setup([app("a")]);
    const inst = host.mount("a", "box");
    await settle();
    router.boot(inst.id);
    router.channel(inst.id, { type: "unresponsive", instanceId: inst.id, silentMs: 12_000 });
    await inst.reload();
    expect(inst.unresponsive).toBe(false);
  });
});

describe("tab mode", () => {
  test("openTab only for apps policy.tabMode allows", async () => {
    const { host } = await setup([app("a"), app("b")], { tabMode: ["a"] });
    expect(() => host.openTab("b")).toThrow(expect.objectContaining({ code: "E_ACCESS_DENIED", hint: expect.stringContaining("tabMode") }));
    expect(host.openTab("a").mode).toBe("tab");
    const off = await setup([app("a")]);
    expect(() => off.host.openTab("a")).toThrow(expect.objectContaining({ code: "E_ACCESS_DENIED" }));
  });

  test("the app runs in the tab: the router attaches its window, without a frame", async () => {
    const { host, router, dom } = await setup([app("a")], { tabMode: "all" });
    const inst = host.openTab("a", { route: "/x", guard: true });
    expect(dom.tabs).toHaveLength(1);
    expect(dom.guards).toBe(1);
    await settle();
    expect(dom.tabs[0]!.src).toBe("https://a.run.test/x");
    expect(router.attached.get(inst.id)).toMatchObject({ window: dom.tabs[0]!.window, origin: "https://a.run.test" });
    expect(router.attached.get(inst.id)!.frame).toBeUndefined();
    expect(inst.frame).toBeNull();
    expect(dom.frames).toHaveLength(0);
    router.boot(inst.id);
    await inst.ready;
    inst.focus();
    expect(dom.tabs[0]!.focused).toBe(1);
    await expect(inst.hibernate()).rejects.toMatchObject({ code: "E_UNSUPPORTED_OPERATION" });
    await expect(inst.moveTo("box")).rejects.toMatchObject({ code: "E_UNSUPPORTED_OPERATION" });
    expect(inst.state).toBe("ready");
    await inst.terminate();
    expect(dom.tabs[0]!.closed).toBe(true);
    expect(router.detached).toContain(inst.id);
  });

  test("closing the tab terminates the instance", async () => {
    vi.useFakeTimers();
    const { host, router, dom } = await setup([app("a")], { tabMode: "all" });
    const inst = host.openTab("a");
    await vi.advanceTimersByTimeAsync(0);
    router.boot(inst.id);
    dom.tabs[0]!.closed = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(inst.state).toBe("terminated");
    expect(host.instances.has(inst.id)).toBe(false);
  });

  test("a blocked popup, and a host whose COOP cuts the tab off, fail with E_RUNTIME_UNSUPPORTED", async () => {
    const { host, dom } = await setup([app("a")], { tabMode: "all" });
    dom.blockPopups = true;
    expect(() => host.openTab("a")).toThrow(expect.objectContaining({ code: "E_RUNTIME_UNSUPPORTED", detail: { reason: "popup-blocked" } }));
    dom.blockPopups = false;
    dom.coop = true;
    const inst = host.openTab("a");
    await expect(inst.ready).rejects.toMatchObject({ code: "E_RUNTIME_UNSUPPORTED", detail: { reason: "opener-blocked" } });
    expect(inst.state).toBe("crashed");
    expect(dom.tabs[0]!.closed).toBe(true);
  });

  test("a single-instance app in a tab is focused, not opened again; tabs do not count towards maxLiveInstances", async () => {
    const { host, dom } = await setup([app("one", { instances: { multiple: false } }), app("b")], { tabMode: "all", maxLiveInstances: 1 });
    const t = host.openTab("one");
    expect(host.openTab("one")).toBe(t);
    expect(host.mount("one", "box")).toBe(t);
    expect(dom.tabs).toHaveLength(1);
    expect(dom.tabs[0]!.focused).toBe(2);
    const m = host.mount("b", "box");
    await settle();
    expect(m.state).toBe("loading");
    expect(t.state).toBe("loading");
  });

  test("a loader's error report crashes the instance at once, with its code and reason", async () => {
    let report: ((id: string, e: GraftError) => void) | undefined;
    const rt: Runtime = { ...runtime, onLoadError: (fn) => ((report = fn), () => (report = undefined)) };
    const host = await createHostWith(
      { logger: silent },
      { router: () => new FakeRouter(), registry: Object.assign(new FakeRegistry(), { apps: new Map([["a", app("a")]]) }) as unknown as Registry, runtime: rt, storage: {} as HostStorage, dom: fakeDom() },
    );
    const inst = host.mount("a", "box");
    await settle();
    report!(inst.id, new GraftError("E_RUNTIME_UNSUPPORTED", "SecurityError", { detail: { reason: "storage-blocked" } }));
    await expect(inst.ready).rejects.toMatchObject({ code: "E_RUNTIME_UNSUPPORTED", detail: { reason: "storage-blocked" } });
    expect(inst.state).toBe("crashed");
  });

  test("the loader's ready gives the frame the app's csp attribute back; a refused direct load starts over through the loader", async () => {
    vi.useFakeTimers();
    try {
      let ready: ((id: string, navigate?: string) => unknown) | undefined;
      const set: string[] = [];
      const navigated: string[] = [];
      const via = { src: "https://a.run.test/__graft/init?to=%2F", origin: "https://a.run.test", sandbox: "allow-scripts", allow: "", name: "graft:a", direct: false, csp: "script-src 'self'", appCsp: "script-src 'strict-dynamic' 'nonce-n'" };
      const start = async (direct: boolean) => {
        const rt: Runtime = {
          ...runtime,
          plan: async () => (direct ? { ...via, src: "https://a.run.test/", direct: true, csp: via.appCsp, fallback: via } : via),
          onLoaderReady: (fn) => ((ready = fn), () => (ready = undefined)),
        };
        const dom = Object.assign(fakeDom(), { setCsp: (_f: FrameLike, csp: string) => void set.push(csp), navigateFrame: (_f: FrameLike, src: string) => void navigated.push(set.length + " " + src) });
        const host = await createHostWith(
          { logger: silent, policy: { readyTimeoutMs: 10_000 } },
          { router: () => new FakeRouter(), registry: Object.assign(new FakeRegistry(), { apps: new Map([["a", app("a")]]) }) as unknown as Registry, runtime: rt, storage: {} as HostStorage, dom },
        );
        const inst = host.mount("a", "box");
        await vi.advanceTimersByTimeAsync(0);
        return { dom, inst };
      };
      const cold = await start(false);
      expect(cold.dom.frames.map((f) => f.src)).toEqual([via.src]);
      expect(ready!(cold.inst.id)).toBe(false);
      expect(set).toEqual([via.appCsp]);
      // With where the loader goes next, the host navigates the frame there, after the attribute changed.
      expect(ready!(cold.inst.id, "/x?y=1")).toBe(true);
      expect(navigated).toEqual(["2 https://a.run.test/x?y=1"]);
      const warm = await start(true);
      expect(warm.dom.frames.map((f) => f.src)).toEqual(["https://a.run.test/"]);
      // Nothing heard from the frame (the loader page met the app's attribute and was refused): via the loader.
      await vi.advanceTimersByTimeAsync(4_000);
      expect(warm.dom.frames.map((f) => f.src)).toEqual([via.src]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a running instance whose new document says nothing under the app's attribute loads again through the loader", async () => {
    vi.useFakeTimers();
    try {
      const via = { src: "https://a.run.test/__graft/init?to=%2F", origin: "https://a.run.test", sandbox: "allow-scripts", allow: "", name: "graft:a", direct: false, csp: "script-src 'self'", appCsp: "script-src 'strict-dynamic' 'nonce-n'" };
      const asked: (boolean | undefined)[] = [];
      const rt: Runtime = {
        ...runtime,
        plan: async (_a, o) => (asked.push(o.loader), o.loader ? via : { ...via, src: "https://a.run.test/", direct: true, csp: via.appCsp, fallback: via }),
      };
      class LoadingFrame extends FakeFrame {
        load?: () => void;
        addEventListener(_t: string, fn: () => void) { this.load = fn; }
        removeEventListener() {}
      }
      const dom = Object.assign(fakeDom(), { createFrame(plan: { src: string }) { const fr = new LoadingFrame(plan.src); dom.frames.push(fr); return fr; } });
      const router = new FakeRouter();
      const host = await createHostWith(
        { logger: silent, policy: { readyTimeoutMs: 6000 } },
        { router: () => router, registry: Object.assign(new FakeRegistry(), { apps: new Map([["a", app("a")]]) }) as unknown as Registry, runtime: rt, storage: {} as HostStorage, dom },
      );
      const inst = host.mount("a", "box");
      await vi.advanceTimersByTimeAsync(0);
      const first = dom.frames[0] as LoadingFrame;
      router.boot(inst.id);
      first.load!();
      await inst.ready;
      // The app reloads itself and says hello again (before or after its load event): nothing to do.
      router.boot(inst.id);
      first.load!();
      first.load!();
      router.boot(inst.id);
      await vi.advanceTimersByTimeAsync(7000);
      expect(dom.frames).toEqual([first]);
      // A document of its own without the SDK, its channel still there (a PDF): left alone.
      first.load!();
      await vi.advanceTimersByTimeAsync(3000);
      expect(dom.frames).toEqual([first]);
      // A document that says nothing, its channel gone (the loader page, refused): through the loader. The router may
      // learn that the channel went away only after the load.
      first.load!();
      router.channel(inst.id, { type: "disconnected", instanceId: inst.id, docSeq: 3 } as never);
      await vi.advanceTimersByTimeAsync(1900);
      expect(dom.frames).toEqual([first]);
      await vi.advanceTimersByTimeAsync(200);
      expect(asked).toEqual([undefined, true]);
      expect(dom.frames.map((fr) => fr.src)).toEqual([via.src]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("checkRuntime probes once per host; without a probe the runtime is fine", async () => {
    const { host } = await setup([app("a")]);
    await expect(host.checkRuntime()).resolves.toEqual({ frame: "ok" });
    const check = vi.fn(async () => ({ frame: "storage-blocked", code: "E_RUNTIME_UNSUPPORTED", message: "no" }));
    const probed = await createHostWith(
      { logger: silent },
      { router: () => new FakeRouter(), registry: new FakeRegistry() as unknown as Registry, runtime: { ...runtime, check }, storage: {} as HostStorage, dom: fakeDom() },
    );
    await expect(probed.checkRuntime()).resolves.toMatchObject({ frame: "storage-blocked" });
    await probed.checkRuntime();
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe("policy", () => {
  test("tabMode defaults and checks", async () => {
    const { resolvePolicy } = await import("../src/policy.js");
    expect(resolvePolicy({}).tabMode).toBe("off");
    expect(resolvePolicy({ tabMode: ["a"] }).tabMode).toEqual(["a"]);
    expect(() => resolvePolicy({ tabMode: "trusted" as "all" })).toThrow(RangeError);
  });

  test("watchdog defaults and checks", async () => {
    const { resolvePolicy } = await import("../src/policy.js");
    expect(resolvePolicy({}).watchdog).toEqual({ timeoutMs: 10_000, action: "report" });
    expect(resolvePolicy({ watchdog: { timeoutMs: 0 } }).watchdog).toEqual({ timeoutMs: 0, action: "report" });
    expect(() => resolvePolicy({ watchdog: { timeoutMs: -1 } })).toThrow(RangeError);
    expect(() => resolvePolicy({ watchdog: { action: "kill" as "terminate" } })).toThrow(RangeError);
  });

  test("defaults and small devices", async () => {
    const { resolvePolicy } = await import("../src/policy.js");
    expect(resolvePolicy({})).toMatchObject({ defaultMethodAccess: "host-only", maxLiveInstances: 8, sharedStorage: "acl", callTimeoutMs: 30_000 });
    expect(resolvePolicy({}, 4).maxLiveInstances).toBe(3);
    expect(resolvePolicy({ callTimeoutMs: 500_000, maxTimeoutMs: 1000 }).callTimeoutMs).toBe(1000);
  });
});

export type { GraftHost };
