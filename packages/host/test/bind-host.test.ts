import { describe, expect, test, vi } from "vitest";
import { decodeFrameName } from "@graftweb/protocol";
import type {
  AttachedInstance,
  ChannelEvent,
  Dom,
  EmitResult,
  FrameLike,
  FramePlan,
  HostEmitOptions,
  HostStorage,
  InstalledApp,
  MethodImpl,
  Registry,
  Router,
  Runtime,
} from "../src/deps.js";
import { createHostWith } from "../src/host.js";
import { FakeEnv, FakeHistory } from "./bind-fakes.js";

class Frame implements FrameLike {
  loads = new Set<() => void>();
  addEventListener(_t: "load", fn: () => void) {
    this.loads.add(fn);
  }
  removeEventListener(_t: "load", fn: () => void) {
    this.loads.delete(fn);
  }
  load() {
    for (const fn of this.loads) fn();
  }
  name: string;
  src: string;
  posts: unknown[] = [];
  replaced: string[] = [];
  contentWindow: unknown = null;
  constructor(plan: FramePlan) {
    this.name = plan.name;
    this.src = plan.src;
  }
  place() {
    const self = this;
    this.contentWindow ??= {
      postMessage: (m: unknown, origin: string) => self.posts.push({ m: structuredClone(m), origin }),
      location: { replace: (u: string) => self.replaced.push(u) },
    };
  }
}

class FakeRouter implements Partial<Router> {
  methods = new Map<string, MethodImpl>();
  listeners = new Map<string, Set<(e: ChannelEvent) => void>>();
  attached = new Map<string, AttachedInstance>();
  answers = new Map<string, () => EmitResult>();
  emitted: { name: string; opts?: HostEmitOptions }[] = [];
  attach(i: AttachedInstance) {
    this.attached.set(i.instanceId, i);
  }
  detach(id: string) {
    this.attached.delete(id);
  }
  onChannel(id: string, fn: (e: ChannelEvent) => void) {
    let s = this.listeners.get(id);
    if (!s) this.listeners.set(id, (s = new Set()));
    s.add(fn);
    return () => s.delete(fn);
  }
  channel(id: string, e: ChannelEvent) {
    for (const fn of this.listeners.get(id) ?? []) fn(e);
  }
  history(id: string, data: Record<string, unknown>) {
    this.channel(id, { type: "history", instanceId: id, data: { graft: "history", ...data } });
  }
  expose(name: string, fn: MethodImpl) {
    this.methods.set(name, fn);
    return () => this.methods.delete(name);
  }
  emit(name: string, _p: unknown, opts?: HostEmitOptions): Promise<EmitResult> | void {
    this.emitted.push({ name, ...(opts ? { opts } : {}) });
    if (!opts?.await) return;
    const a = this.answers.get(name);
    return Promise.resolve(a ? a() : { cancelled: false, payload: undefined, errors: [] });
  }
  on() {
    return Object.assign(() => {}, { subscribed: Promise.resolve(), onRevoked() {} });
  }
  stats() {
    return { channels: 0, pendingCalls: 0, oldestPendingMs: 0, subscriptions: 0, messagesPerSecond: 0, bytesPerSecond: 0 };
  }
  dispose() {}
  boot(id: string) {
    this.channel(id, { type: "connected", instanceId: id, role: "app", docSeq: 1 });
    this.channel(id, { type: "ready", instanceId: id, docSeq: 1 });
  }
}

function app(id: string, bindable = true): InstalledApp {
  const manifest = { id, name: id, version: "1.0.0", ...(bindable ? { routing: { bindable: true } } : {}) };
  return { appId: id, name: id, activeVersion: "1.0.0", manifest: manifest as unknown as InstalledApp["manifest"], contentHash: "h", installedAt: 0, size: 1 };
}

const runtime: Runtime = {
  async plan(a, o) {
    const origin = "https://" + a.appId + ".run.test";
    return { src: origin + o.route, origin, sandbox: "allow-scripts allow-same-origin", allow: "", name: "graft:" + a.appId, direct: true };
  },
  prewarm: vi.fn(async () => {}),
};
const silent = { debug() {}, info() {}, warn() {}, error() {} };
const settle = () => new Promise((r) => setTimeout(r, 0));
/** The binding code loads with a dynamic import: a few turns. */
async function loaded(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await settle();
  if (!cond()) throw new Error("timed out");
}

async function setup(url = "/products/42", apps = [app("a"), app("b"), app("plain", false)]) {
  const history = new FakeHistory(url);
  const env = new FakeEnv(() => history);
  const router = new FakeRouter();
  const frames: Frame[] = [];
  const dom: Dom = {
    createFrame: (plan) => {
      const f = new Frame(plan);
      frames.push(f);
      return f;
    },
    place: (f) => (f as Frame).place(),
    move: () => false,
    remove: (f) => void frames.splice(frames.indexOf(f as Frame), 1),
    isVisible: () => true,
    bindEnv: () => env,
    now: () => env.t,
    deviceMemory: () => 8,
  };
  const registry = {
    list: async () => apps,
    get: async (id: string) => apps.find((a) => a.appId === id),
    subscribe: () => () => {},
  };
  const host = await createHostWith(
    { logger: silent },
    {
      router: () => router as unknown as Router,
      registry: registry as unknown as Registry,
      runtime,
      storage: {} as HostStorage,
      dom,
      historyAdapter: () => history,
    },
  );
  return { host, history, env, router, frames };
}

describe("binding through the host", () => {
  test("mount with bind: the route comes from the host URL, the frame name carries the seed", async () => {
    const { host, frames, history } = await setup("/products/42?tab=a");
    const inst = host.mount("a", "box", { bind: { path: "/products" } });
    await loaded(() => frames.length > 0);
    expect(inst.binding).toMatchObject({ mode: "path", key: "path:/products", route: "/42?tab=a" });
    expect(host.bindings.get("path:/products")).toBe(inst.binding);
    expect(frames[0]!.src).toBe("https://a.run.test/42?tab=a");
    expect(decodeFrameName(frames[0]!.name)).toMatchObject({ appId: "a", seed: { route: "/42?tab=a", mode: "host", host: "https://host.test" } });
    expect(history.entries[0]!.state!.b["path:/products"]!.route).toBe("/42?tab=a");
    expect(inst.historyMode).toBe("path");
  });

  test("history messages reach the binding; the app's route and navigate events follow", async () => {
    const { host, router, frames, history, env } = await setup();
    const inst = host.mount("a", "box", { bind: { path: "/products" } });
    await loaded(() => frames.length > 0);
    const seen: unknown[] = [];
    inst.on("navigate", (r, info) => seen.push([r, info]));
    router.history(inst.id, { t: "ready", route: "/42", mode: "host", v: 1 });
    env.input();
    router.history(inst.id, { t: "push", route: "/43", user: false, ack: 0 });
    expect(history.url).toBe("/products/43");
    expect(inst.route).toBe("/43");
    expect(seen).toEqual([["/43", { kind: "push", hostUrl: "/products/43" }]]);
    expect(frames[0]!.posts.map((p: any) => [p.m.t, p.origin])).toEqual([["sync", "https://a.run.test"], ["sync", "https://a.run.test"]]);
    expect(decodeFrameName(frames[0]!.name)!.seed!.route).toBe("/43");
    // The SDK's own route reports do not move a bound app.
    router.boot(inst.id);
    (router.methods.get("graft.app.route") as MethodImpl)("/elsewhere", { caller: { kind: "app", appId: "a", instanceId: inst.id } });
    expect(inst.route).toBe("/43");
    expect(host.diagnostics().bindings[0]).toMatchObject({ key: "path:/products", shim: "active", route: "/43", hostUrl: "/products/43" });
  });

  test("instance.navigate on a bound instance changes the host URL first", async () => {
    const { host, frames, history } = await setup();
    const inst = host.mount("a", "box", { bind: { path: "/products" } });
    await loaded(() => frames.length > 0);
    await inst.navigate("/7");
    expect(history.url).toBe("/products/7");
    expect(history.entries.length).toBe(2);
    expect((frames[0]!.posts.at(-1) as any).m).toMatchObject({ t: "pop", route: "/7", cause: "host" });
    await inst.navigate("/8", { replace: true });
    expect(history.entries.length).toBe(2);
    await expect(inst.navigate("//x")).rejects.toThrow(TypeError);
  });

  test("an unbound instance the app does not navigate loads the route in place", async () => {
    const { host, router, frames } = await setup();
    const inst = host.mount("plain", "box");
    await settle();
    router.boot(inst.id);
    await inst.navigate("/y");
    expect(frames.length).toBe(1);
    expect(frames[0]!.replaced).toEqual(["https://plain.run.test/y"]);
    expect(inst.route).toBe("/y");
    expect(inst.state).toBe("ready");
  });

  test("bind needs a bindable app, no route, and a free path; a new instance that cannot be bound crashes", async () => {
    const { host, frames } = await setup();
    const plain = host.mount("plain", "box", { bind: { path: "/products" } });
    await expect(plain.ready).rejects.toMatchObject({ code: "E_UNSUPPORTED_OPERATION", detail: { reason: "not-bindable" } });
    expect(plain.state).toBe("crashed");
    expect(frames).toEqual([]);
    expect(() => host.mount("a", "box", { bind: { path: "/products" }, route: "/x" })).toThrow(TypeError);
    const a = host.mount("a", "box", { bind: { path: "/products" } });
    const nested = host.mount("b", "box2", { bind: { path: "/products/b" } });
    await expect(nested.ready).rejects.toMatchObject({ code: "E_EXISTS", detail: { key: "path:/products" } });
    const bad = host.mount("b", "box3", { bind: { path: "no-slash" } });
    await expect(bad.ready).rejects.toMatchObject({ code: "E_UNSUPPORTED_OPERATION", detail: { reason: "invalid-options" } });
    const b = host.mount("b", "box4", { bind: { param: "side" } });
    await loaded(() => !!b.binding);
    expect(host.bindings.list().map((x) => x.key)).toEqual(["path:/products", "param:side"]);
    await expect(host.bindings.bind(a, { param: "side" })).rejects.toMatchObject({ code: "E_EXISTS" });
    expect(a.binding!.key).toBe("path:/products");
    await a.terminate();
    expect(a.binding).toBeNull();
    expect(host.bindings.list()).toEqual([b.binding]);
  });

  test("release: the frame name loses its seed, the host URL stays", async () => {
    const { host, frames, history } = await setup();
    const inst = host.mount("a", "box", { bind: { path: "/products" } });
    await loaded(() => frames.length > 0);
    inst.binding!.release();
    expect(frames[0]!.name).toBe("graft:a");
    expect(inst.binding).toBeNull();
    expect(history.url).toBe("/products/42");
    const b = await host.bindings.bind(inst, { param: "p" });
    expect(inst.binding).toBe(b);
    expect(b.key).toBe("param:p");
    expect(decodeFrameName(frames[0]!.name)!.seed!.route).toBe("/");
  });

  test("isolated: the seed says so, the host URL never changes", async () => {
    const { host, router, frames, history } = await setup();
    const inst = host.mount("a", "box", { history: "isolated", route: "/start" });
    await loaded(() => frames.length > 0);
    expect(decodeFrameName(frames[0]!.name)!.seed).toMatchObject({ route: "/start", mode: "isolated" });
    router.history(inst.id, { t: "push", route: "/next", user: true, ack: 0 });
    expect(inst.route).toBe("/next");
    expect(history.calls).toEqual([]);
    expect(decodeFrameName(frames[0]!.name)!.seed!.route).toBe("/next");
    expect(host.diagnostics().bindings).toMatchObject([{ key: "isolated:" + inst.id, mode: "isolated", route: "/next" }]);
  });

  test("a bound app without the SDK is ready a moment after its shim's ready, or after a later load", async () => {
    vi.useFakeTimers();
    const { host, router, frames } = await setup();
    const inst = host.mount("a", "box", { bind: { path: "/products" } });
    await vi.advanceTimersByTimeAsync(0);
    router.history(inst.id, { t: "ready", route: "/42", mode: "host", v: 1 });
    await vi.advanceTimersByTimeAsync(800);
    frames[0]!.load();
    await vi.advanceTimersByTimeAsync(999);
    expect(inst.state).toBe("loading");
    await vi.advanceTimersByTimeAsync(1);
    expect(inst.state).toBe("ready");
    // Not loaded again for want of a hello.
    expect(frames.length).toBe(1);
    expect(inst.timings.shimReady).toBeDefined();
    expect(inst.timings.appConnected).toBeUndefined();
    vi.useRealTimers();
  });

  test("ready without the SDK survives its loader's channel going away", async () => {
    vi.useFakeTimers();
    const { host, router } = await setup();
    const inst = host.mount("a", "box", { bind: { path: "/products" } });
    await vi.advanceTimersByTimeAsync(0);
    router.channel(inst.id, { type: "connected", instanceId: inst.id, role: "loader", docSeq: 1 });
    router.history(inst.id, { t: "ready", route: "/42", mode: "host", v: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(inst.state).toBe("ready");
    router.channel(inst.id, { type: "disconnected", instanceId: inst.id });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(inst.state).toBe("ready");
    vi.useRealTimers();
  });

  test("a binding that fails before the app is found still fails the boot", async () => {
    const { host } = await setup();
    const a = host.mount("a", "box", { bind: { param: "x" } });
    await settle();
    await settle();
    const b = host.mount("b", "box2", { bind: { param: "x" } });
    await expect(b.ready).rejects.toMatchObject({ code: "E_EXISTS" });
    expect(a.binding?.key).toBe("param:x");
  });

  test("with the SDK, its hello wins", async () => {
    vi.useFakeTimers();
    const { host, router, frames } = await setup();
    const inst = host.mount("a", "box", { bind: { path: "/products" } });
    await vi.advanceTimersByTimeAsync(0);
    router.history(inst.id, { t: "ready", route: "/42", mode: "host", v: 1 });
    frames[0]!.load();
    router.channel(inst.id, { type: "connected", instanceId: inst.id, role: "app", docSeq: 1 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(inst.state).toBe("booting");
    vi.useRealTimers();
  });

  test("isolated: the same message limits as a binding", async () => {
    const { host, router, frames } = await setup();
    const inst = host.mount("a", "box", { history: "isolated", route: "/start" });
    await loaded(() => frames.length > 0);
    const seen: string[] = [];
    inst.on("navigate", (r) => seen.push(r));
    for (let i = 0; i < 150; i++) router.history(inst.id, { t: "replace", route: "/r" + i, ack: 0 });
    expect(seen.length).toBe(100);
    expect(host.diagnostics().bindings[0]!.counts["message-flood"]).toBe(50);
  });

  test("the app's context says how it is bound", async () => {
    const { host, router, frames } = await setup();
    void frames;
    const inst = host.mount("a", "box", { bind: { param: "p" } });
    await loaded(() => !!inst.binding && !!router.attached.get(inst.id));
    const ctx = router.attached.get(inst.id)!.context!();
    expect(ctx.binding).toEqual({ mode: "param" });
  });
});
