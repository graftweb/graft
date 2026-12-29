import { afterEach, describe, expect, test, vi } from "vitest";
import { GraftError, defineContract, method, type EventContext, type EventHandler, type Subscription } from "@graftweb/protocol";
import { GraftApp } from "../src/app.js";
import { connectWith, resetConnection } from "../src/connect.js";
import type { AppEndpoint, CreateAppStorage } from "../src/deps.js";
import { installDiagnostics } from "../src/diagnostics.js";
import { createStandaloneEndpoint } from "../src/standalone.js";

class FakeEndpoint {
  instanceId = "i1";
  appId = "com.acme.report";
  docSeq = 1;
  host = { origin: "https://erp.test", caps: ["batch"] };
  context: Record<string, unknown> = {
    appId: "com.acme.report",
    instanceId: "i1",
    version: "1.2.0",
    params: { orderId: "42" },
    route: "/orders/42",
    host: { name: "Acme ERP", sdkVersion: "0.0.0" },
    locale: "zh-CN",
  };
  handlers = new Map<string, EventHandler>();
  calls: { target: unknown; method: string; args: unknown[] }[] = [];
  readied = 0;
  closed = false;

  on(event: string, fn: EventHandler): Subscription {
    this.handlers.set(event, fn);
    return Object.assign(() => this.handlers.delete(event), { subscribed: Promise.resolve(), onRevoked() {} });
  }
  async call(target: unknown, method: string, ...args: unknown[]) {
    this.calls.push({ target, method, args });
    return "ok";
  }
  ready() {
    this.readied++;
  }
  close() {
    this.closed = true;
  }
  expose() {
    return () => {};
  }
  with() {
    return this;
  }
  remote() {
    return {};
  }
  emit() {}
  declareEvent() {}
  requestPort() {
    return Promise.reject(new Error("no"));
  }
  onState() {
    return () => {};
  }

  /** The host emits a lifecycle event to this document. */
  async fire(name: string, payload: unknown, o: { await?: boolean; cancelable?: boolean } = {}) {
    const fn = this.handlers.get(name);
    if (!fn) throw new Error("no subscription to " + name);
    const ev: EventContext = {
      source: { kind: "host" },
      name,
      awaitable: !!o.await,
      cancelable: !!o.cancelable,
      signal: new AbortController().signal,
      cancel: (reason?: string) => ({ cancelled: true, ...(reason === undefined ? {} : { reason }) }),
    };
    return fn(payload, ev);
  }
}

const asEndpoint = (f: FakeEndpoint) => f as unknown as AppEndpoint;
const tick = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  resetConnection();
  vi.useRealTimers();
});

describe("GraftApp", () => {
  test("context comes from the welcome and follows graft.context", async () => {
    const ep = new FakeEndpoint();
    const app = new GraftApp(asEndpoint(ep), { autoRoute: false, diagnostics: false });
    expect(app.context).toMatchObject({
      appId: "com.acme.report",
      instanceId: "i1",
      version: "1.2.0",
      params: { orderId: "42" },
      route: "/orders/42",
      host: { name: "Acme ERP", origin: "https://erp.test", capabilities: ["batch"] },
      locale: "zh-CN",
      diagnostics: { errors: true, console: false },
    });
    const seen: string[] = [];
    app.onContext((c) => seen.push(c.theme?.mode ?? "none"));
    await ep.fire("graft.context", { ...ep.context, theme: { mode: "dark" } });
    expect(app.context.theme).toEqual({ mode: "dark" });
    expect(seen).toEqual(["dark"]);
  });

  test("context.user keeps only its display fields; timeZone is a string", async () => {
    const ep = new FakeEndpoint();
    const app = new GraftApp(asEndpoint(ep), { autoRoute: false, diagnostics: false });
    expect(app.context.user).toBeUndefined();
    expect(app.context.timeZone).toBeUndefined();
    await ep.fire("graft.context", { ...ep.context, user: { id: "u1", displayName: "Ada", avatar: "https://x.test/a.png", token: "t" }, timeZone: "Asia/Shanghai" });
    expect(app.context.user).toEqual({ id: "u1", displayName: "Ada", avatar: "https://x.test/a.png" });
    expect(app.context.timeZone).toBe("Asia/Shanghai");
    await ep.fire("graft.context", { ...ep.context, user: { id: 1 } });
    expect(app.context.user).toBeUndefined();
  });

  test("suspend runs onSuspend hooks and returns the snapshot; resume hands it back", async () => {
    const ep = new FakeEndpoint();
    const app = new GraftApp(asEndpoint(ep), { autoRoute: false, diagnostics: false });
    app.onSuspend(() => app.setSnapshot({ tab: 3 }));
    await expect(ep.fire("graft.lifecycle.suspend", {}, { await: true })).resolves.toEqual({ snapshot: { tab: 3 } });
    const got: unknown[] = [];
    app.onResume((s) => got.push(s));
    await ep.fire("graft.lifecycle.resume", { snapshot: { tab: 3 } });
    expect(got).toEqual([{ tab: 3 }]);
    // Registered after the event: still called with the snapshot.
    const late: unknown[] = [];
    app.onResume((s) => late.push(s));
    await tick();
    expect(late).toEqual([{ tab: 3 }]);
  });

  test("a slow onSuspend hook does not hold the host past the limit", async () => {
    vi.useFakeTimers();
    const ep = new FakeEndpoint();
    const app = new GraftApp(asEndpoint(ep), { autoRoute: false, diagnostics: false });
    app.onSuspend(() => new Promise(() => {}));
    const r = ep.fire("graft.lifecycle.suspend", {}, { await: true });
    await vi.advanceTimersByTimeAsync(3001);
    await expect(r).resolves.toEqual({});
  });

  test("setSnapshot refuses large or non-JSON state", () => {
    const app = new GraftApp(asEndpoint(new FakeEndpoint()), { autoRoute: false, diagnostics: false });
    expect(() => app.setSnapshot("x".repeat(70_000))).toThrow(RangeError);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => app.setSnapshot(cyclic as never)).toThrow(TypeError);
  });

  test("onUpdate returning false cancels the update notice", async () => {
    const ep = new FakeEndpoint();
    const app = new GraftApp(asEndpoint(ep), { autoRoute: false, diagnostics: false });
    await expect(ep.fire("graft.lifecycle.update", { version: "2.0.0" }, { await: true, cancelable: true })).resolves.toBeUndefined();
    app.onUpdate(() => false);
    await expect(ep.fire("graft.lifecycle.update", { version: "2.0.0" }, { await: true, cancelable: true })).resolves.toMatchObject({ cancelled: true });
  });

  test("navigate is handled only with a router hook", async () => {
    const ep = new FakeEndpoint();
    const app = new GraftApp(asEndpoint(ep), { autoRoute: false, diagnostics: false });
    await expect(ep.fire("graft.lifecycle.navigate", { route: "/a" }, { await: true })).resolves.toBeUndefined();
    const routes: string[] = [];
    app.onNavigate((r) => void routes.push(r));
    await expect(ep.fire("graft.lifecycle.navigate", { route: "/a" }, { await: true })).resolves.toEqual({ route: "/a", handled: true });
    expect(routes).toEqual(["/a"]);
  });

  test("ready() once; title, route and exit go to host built-ins", async () => {
    const ep = new FakeEndpoint();
    const app = new GraftApp(asEndpoint(ep), { autoRoute: false, diagnostics: false });
    app.ready();
    app.ready();
    expect(ep.readied).toBe(1);
    app.setTitle("Orders");
    app.reportRoute("/orders");
    app.reportRoute("/orders");
    app.exit();
    expect(ep.calls.map((c) => [c.target, c.method, ...c.args])).toEqual([
      ["host", "graft.app.title", "Orders"],
      ["host", "graft.app.route", "/orders"],
      ["host", "graft.app.exit"],
    ]);
  });

  test("after ready, history changes are reported as routes", async () => {
    const ep = new FakeEndpoint();
    const listeners = new Map<string, () => void>();
    const loc = { pathname: "/", search: "", hash: "" };
    const history = {
      pushState(_s: unknown, _t: string, url: string) {
        loc.pathname = url;
      },
      replaceState(_s: unknown, _t: string, url: string) {
        loc.pathname = url;
      },
    };
    const win = {
      history,
      location: loc,
      addEventListener: (n: string, fn: () => void) => listeners.set(n, fn),
      removeEventListener: (n: string) => listeners.delete(n),
    } as unknown as Window;
    const app = new GraftApp(asEndpoint(ep), { window: win, diagnostics: false });
    app.ready();
    // The route watcher is a chunk loaded at ready().
    await vi.waitFor(() => expect(listeners.has("popstate")).toBe(true));
    win.history.pushState(null, "", "/orders/7");
    loc.pathname = "/back";
    listeners.get("popstate")!();
    expect(ep.calls.filter((c) => c.method === "graft.app.route").map((c) => c.args[0])).toEqual(["/", "/orders/7", "/back"]);
    app.close();
    expect(listeners.size).toBe(0);
    expect(ep.closed).toBe(true);
  });

  test("storage loads its client on first use", async () => {
    const ep = new FakeEndpoint();
    const fake = {
      app: async () => "root",
      shared: async (n: string) => "shared:" + n,
      batch: async () => [],
      lock: async (_n: string, fn: (l: null) => unknown) => fn(null),
      estimate: async () => ({}),
      persistent: false,
    };
    const create = vi.fn(() => fake as unknown as ReturnType<CreateAppStorage>);
    const app = new GraftApp(asEndpoint(ep), { autoRoute: false, diagnostics: false, loadStorage: async () => create as unknown as CreateAppStorage });
    expect(create).not.toHaveBeenCalled();
    expect(app.storage.persistent).toBe(true);
    await expect(app.storage.app()).resolves.toBe("root");
    await expect(app.storage.shared("acme.erp/invoices")).resolves.toBe("shared:acme.erp/invoices");
    expect(create).toHaveBeenCalledTimes(1);
    expect(app.storage.persistent).toBe(false);
    const bare = new GraftApp(asEndpoint(new FakeEndpoint()), { autoRoute: false, diagnostics: false });
    await expect(bare.storage.app()).rejects.toMatchObject({ code: "E_STORAGE_UNSUPPORTED" });
  });
});

describe("diagnostics", () => {
  test("errors and rejections are batched and throttled; console only when asked", async () => {
    const listeners = new Map<string, (e: unknown) => void>();
    const target = {
      addEventListener: (n: string, fn: (e: unknown) => void) => listeners.set(n, fn),
      removeEventListener: (n: string) => listeners.delete(n),
    } as unknown as Window;
    const sent: unknown[][] = [];
    const con = { error: vi.fn(), warn: vi.fn() };
    const off = installDiagnostics({ errors: true, console: true, send: (i) => sent.push(i), target, console_: con, now: () => 1000 });
    listeners.get("error")!({ error: new TypeError("bad") });
    listeners.get("unhandledrejection")!({ reason: "nope" });
    con.warn("careful", 1);
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject([
      { kind: "error", message: "TypeError: bad" },
      { kind: "unhandledrejection", message: "nope" },
      { kind: "console", level: "warn", message: "careful 1" },
    ]);
    for (let i = 0; i < 50; i++) listeners.get("error")!({ message: "spam " + i });
    await tick();
    expect(sent[1]).toHaveLength(17);
    off();
    expect(listeners.size).toBe(0);
  });
});

describe("connect", () => {
  const embeddedWindow = () => ({ parent: {}, opener: null }) as unknown as Window;

  test("is idempotent", async () => {
    const ep = new FakeEndpoint();
    const connectEndpoint = vi.fn(async () => asEndpoint(ep));
    const a = connectWith({ autoRoute: false, diagnostics: false }, { connectEndpoint, window: embeddedWindow() });
    const b = connectWith({}, { connectEndpoint, window: embeddedWindow() });
    expect(await a).toBe(await b);
    expect(connectEndpoint).toHaveBeenCalledTimes(1);
  });

  test("outside a host: fails, or runs standalone when asked", async () => {
    const top = { opener: null } as unknown as Window & { parent: unknown };
    (top as { parent: unknown }).parent = top;
    const connectEndpoint = vi.fn(async () => asEndpoint(new FakeEndpoint()));
    await expect(connectWith({}, { connectEndpoint, window: top })).rejects.toMatchObject({ code: "E_TARGET_UNAVAILABLE" });
    const app = await connectWith({ fallback: "standalone", diagnostics: false }, { connectEndpoint, window: top });
    expect(app.context.instanceId).toBe("standalone");
    expect(connectEndpoint).not.toHaveBeenCalled();
  });

  test("a handshake timeout falls back to standalone when asked", async () => {
    const connectEndpoint = async () => {
      throw new GraftError("E_TIMEOUT", "no welcome");
    };
    const app = await connectWith({ fallback: "standalone", diagnostics: false }, { connectEndpoint, window: embeddedWindow() });
    expect(app.context.appId).toBe("standalone");
  });
});

describe("standalone endpoint", () => {
  test("own methods and events work, host methods do not", async () => {
    const ep = createStandaloneEndpoint({ appId: "a" });
    ep.expose("x.add", (a: number, b: number) => a + b);
    await expect(ep.call("a", "x.add", 1, 2)).resolves.toBe(3);
    await expect(ep.call("host", "erp.get")).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
    ep.on("e.check", (p: unknown) => ({ ...(p as object), checked: true }));
    await expect(ep.emit("e.check", { id: 1 }, { await: true })).resolves.toMatchObject({ cancelled: false, payload: { id: 1, checked: true } });
    ep.on("e.veto", (_p, ev) => ev.cancel("no"));
    await expect(ep.emit("e.veto", {}, { await: true, cancelable: true })).resolves.toMatchObject({ cancelled: true, reason: "no" });
  });

  test("contract schemas check arguments and results", async () => {
    const int = { "~standard": { version: 1 as const, vendor: "test", validate: (v: unknown) => (Number.isInteger(v) ? { value: v as number } : { issues: [{ message: "not an integer" }] }) } };
    const X = defineContract("x", { methods: { half: method<(n: number) => number>({ args: [int], returns: int }) } });
    const ep = createStandaloneEndpoint({ appId: "a" });
    ep.expose(X, { half: (n: number) => n / 2 });
    await expect(ep.remote("a", X).half(4)).resolves.toBe(2);
    await expect(ep.remote("a", X).half(1.5)).rejects.toMatchObject({ code: "E_SERIALIZE", detail: { issues: [{ at: "args[0]" }] } });
    await expect(ep.remote("a", X).half(3)).rejects.toMatchObject({ code: "E_SERIALIZE", detail: { issues: [{ at: "result" }] } });
  });
});

describe("history shim", () => {
  function fakeShim(mode: "host" | "isolated" = "host") {
    const pops: Array<{ fn: (e: { route: string; state: unknown; cause: "traverse" | "host" }) => unknown; traverse: boolean }> = [];
    const shim = {
      v: 1 as const,
      mode,
      bound: mode === "host",
      index: 2,
      length: 5,
      // As the shim: one handler at a time, a later one replaces it.
      onPop(fn: (e: { route: string; state: unknown; cause: "traverse" | "host" }) => unknown, o?: { traverse?: boolean }) {
        const entry = { fn, traverse: o?.traverse !== false };
        pops.splice(0, pops.length, entry);
        return () => {
          if (pops[0] === entry) pops.splice(0, 1);
        };
      },
      onChange: () => () => {},
    };
    return { shim, pops };
  }
  const winWith = (shim: unknown) => {
    const listeners = new Map<string, () => void>();
    const history = { length: 3, pushState() {}, replaceState() {} };
    return {
      listeners,
      win: {
        __graftHistory: shim,
        history,
        location: { pathname: "/", search: "", hash: "" },
        addEventListener: (n: string, fn: () => void) => listeners.set(n, fn),
        removeEventListener: (n: string) => listeners.delete(n),
      } as unknown as Window,
    };
  };

  test("with a shim, ready() does not watch history: the shim reports routes", async () => {
    const { shim } = fakeShim();
    const { win, listeners } = winWith(shim);
    const ep = new FakeEndpoint();
    const app = new GraftApp(asEndpoint(ep), { window: win, diagnostics: false });
    app.ready();
    await new Promise((r) => setTimeout(r, 20));
    expect(listeners.size).toBe(0);
    expect(ep.calls.filter((c) => c.method === "graft.app.route")).toEqual([]);
  });

  test("app.history reads the shim, or the window's history without one", () => {
    const { shim } = fakeShim();
    const bound = new GraftApp(asEndpoint(new FakeEndpoint()), { window: winWith(shim).win, autoRoute: false, diagnostics: false });
    expect({ ...bound.history }).toEqual({ bound: true, mode: "host", index: 2, length: 5 });
    const plain = new GraftApp(asEndpoint(new FakeEndpoint()), { window: winWith(undefined).win, autoRoute: false, diagnostics: false });
    expect({ ...plain.history }).toEqual({ bound: false, mode: null, index: 2, length: 3 });
  });

  test("onNavigate takes host pops; with { pop: true } traversals too; the unsubscribe removes both", async () => {
    const { shim, pops } = fakeShim();
    const ep = new FakeEndpoint();
    const app = new GraftApp(asEndpoint(ep), { window: winWith(shim).win, autoRoute: false, diagnostics: false });
    const seen: unknown[] = [];
    const off = app.onNavigate((route, info) => void seen.push([route, info]));
    expect(pops.map((p) => p.traverse)).toEqual([false]);
    await pops[0]!.fn({ route: "/7", state: { s: 1 }, cause: "host" });
    await ep.fire("graft.lifecycle.navigate", { route: "/8" }, { await: true });
    expect(seen).toEqual([
      ["/7", { route: "/7", cause: "host", state: { s: 1 } }],
      ["/8", { cause: "navigate" }],
    ]);
    off();
    expect(pops).toEqual([]);
    await expect(ep.fire("graft.lifecycle.navigate", { route: "/9" }, { await: true })).resolves.toBeUndefined();
    app.onNavigate(() => {}, { pop: true });
    expect(pops.map((p) => p.traverse)).toEqual([true]);
  });

  test("several onNavigate hooks share the shim's one handler: host pops go to all, traversals to those with pop", async () => {
    const { shim, pops } = fakeShim();
    const ep = new FakeEndpoint();
    const app = new GraftApp(asEndpoint(ep), { window: winWith(shim).win, autoRoute: false, diagnostics: false });
    const seen: string[] = [];
    const offA = app.onNavigate((r, i) => void seen.push("a " + r + " " + i.cause));
    const offB = app.onNavigate((r, i) => void seen.push("b " + r + " " + i.cause), { pop: true });
    expect(pops.map((p) => p.traverse)).toEqual([true]);
    await pops[0]!.fn({ route: "/h", state: null, cause: "host" });
    await pops[0]!.fn({ route: "/t", state: null, cause: "traverse" });
    await ep.fire("graft.lifecycle.navigate", { route: "/n" }, { await: true });
    expect(seen).toEqual(["a /h host", "b /h host", "b /t traverse", "a /n navigate", "b /n navigate"]);
    offB();
    expect(pops.map((p) => p.traverse)).toEqual([false]);
    seen.length = 0;
    await pops[0]!.fn({ route: "/h2", state: null, cause: "host" });
    expect(seen).toEqual(["a /h2 host"]);
    offA();
    expect(pops).toEqual([]);
    await expect(ep.fire("graft.lifecycle.navigate", { route: "/x" }, { await: true })).resolves.toBeUndefined();
  });

  test("the context tells how the host binds the app", () => {
    const ep = new FakeEndpoint();
    expect(new GraftApp(asEndpoint(ep), { autoRoute: false, diagnostics: false }).context.binding).toBeNull();
    ep.context = { ...ep.context, binding: { mode: "param" } };
    expect(new GraftApp(asEndpoint(ep), { autoRoute: false, diagnostics: false }).context.binding).toEqual({ mode: "param" });
    ep.context = { ...ep.context, binding: { mode: "tab" } };
    expect(new GraftApp(asEndpoint(ep), { autoRoute: false, diagnostics: false }).context.binding).toBeNull();
  });
});

