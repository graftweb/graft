import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { decodeFrameName, type HistoryHostMessage } from "@graftweb/protocol";
import { HostBinding, type BindingContext, type BoundInstance, type NavigateInfo } from "../src/bind/binding.js";
import type { BindEnv } from "../src/bind/env.js";
import { BindingTable } from "../src/bind/table.js";
import { STATE_LIMITS } from "../src/bind/state.js";
import type { BindOptions, GraftEntryState, HostHistoryAdapter, HostLocation, HostNavigationKind } from "../src/bind/types.js";

/** A joint session history with one document: entries, an index, popstate as a later task. */
class FakeHistory implements HostHistoryAdapter {
  entries: { url: string; state?: GraftEntryState }[];
  index = 0;
  fns = new Set<(l: HostLocation, k: HostNavigationKind) => void>();
  calls: string[] = [];
  disposed = 0;
  stateful = true;
  constructor(url: string) {
    this.entries = [{ url }];
  }
  loc(): HostLocation {
    const e = this.entries[this.index]!;
    const u = new URL(e.url, "https://host.test");
    return { pathname: u.pathname, search: u.search, hash: u.hash, ...(e.state ? { state: structuredClone(e.state) } : {}) };
  }
  current() {
    return this.loc();
  }
  navigate(url: string, o: { replace: boolean; state?: GraftEntryState }) {
    this.calls.push((o.replace ? "replace " : "push ") + url);
    const entry = { url, ...(o.state ? { state: structuredClone(o.state) } : {}) };
    if (o.replace) this.entries[this.index] = entry;
    else {
      this.entries.splice(this.index + 1, Infinity, entry);
      this.index++;
    }
    this.fire(o.replace ? "replace" : "push");
  }
  /** The host's own code navigates (observeHostCalls). */
  hostNavigate(url: string, replace = false) {
    if (replace) this.entries[this.index] = { url, ...(this.entries[this.index]!.state ? { state: this.entries[this.index]!.state } : {}) };
    else {
      this.entries.splice(this.index + 1, Infinity, { url });
      this.index++;
    }
    this.fire(replace ? "replace" : "push");
  }
  listen(fn: (l: HostLocation, k: HostNavigationKind) => void) {
    this.fns.add(fn);
    return () => this.fns.delete(fn);
  }
  go(d: number) {
    this.calls.push("go " + d);
    const to = this.index + d;
    if (to < 0 || to >= this.entries.length) return;
    queueMicrotask(() => {
      this.index = to;
      this.fire("traverse");
    });
  }
  /** The user presses back or forward. */
  traverse(d: number) {
    this.index += d;
    this.fire("traverse");
  }
  dispose() {
    this.disposed++;
  }
  fire(k: HostNavigationKind) {
    const l = this.loc();
    for (const fn of [...this.fns]) fn(l, k);
  }
  get url() {
    return this.entries[this.index]!.url;
  }
}

class FakeEnv implements BindEnv {
  origin = "https://host.test";
  t = 0;
  store = new Map<string, string>();
  inputs = new Set<() => void>();
  title = "";
  constructor(private h: () => FakeHistory) {}
  now() {
    return this.t;
  }
  historyLength() {
    return this.h().entries.length;
  }
  go(d: number) {
    this.h().go(d);
  }
  session = {
    getItem: (k: string) => this.store.get(k) ?? null,
    setItem: (k: string, v: string) => void this.store.set(k, v),
    removeItem: (k: string) => void this.store.delete(k),
  };
  onUserInput(fn: () => void) {
    this.inputs.add(fn);
    return () => this.inputs.delete(fn);
  }
  input() {
    for (const fn of this.inputs) fn();
  }
  setTitle(t: string) {
    this.title = t;
  }
}

class FakeInst implements BoundInstance {
  posts: HistoryHostMessage[] = [];
  name = "";
  replaced: string[] = [];
  routes: [string, NavigateInfo][] = [];
  constructor(readonly id: string, readonly appId: string) {}
  postHistory(m: HistoryHostMessage) {
    this.posts.push(structuredClone(m));
    return true;
  }
  setFrameName(n: string) {
    this.name = n;
  }
  replaceLocation(r: string) {
    this.replaced.push(r);
  }
  routed(r: string, info: NavigateInfo) {
    this.routes.push([r, info]);
  }
  last(t?: string) {
    const list = t ? this.posts.filter((p) => p.t === t) : this.posts;
    return list[list.length - 1] as any;
  }
}

let history: FakeHistory;
let env: FakeEnv;
let table: BindingTable;
let ctx: BindingContext;
let seq = 0;
const logger = { debug() {}, info() {}, warn: vi.fn(), error() {} };

function start(url: string) {
  history = new FakeHistory(url);
  env = new FakeEnv(() => history);
  table = new BindingTable(env);
  ctx = { table, logger, defaultAdapter: () => history, shimTimeoutMs: 1000 };
}

function bind(opts: BindOptions, appId = "a") {
  const inst = new FakeInst("i" + ++seq, appId);
  const b = new HostBinding(ctx, inst, { adapter: history, ...("path" in opts ? { hostParams: ["lang"] } : {}), ...opts });
  inst.name = b.frameName();
  b.frameCreated();
  history.calls = [];
  return { b, inst };
}

const msg = (m: Record<string, unknown>) => ({ graft: "history", ...m });
/** The app's document starts and says ready. */
function ready(b: HostBinding, route: string, state?: unknown) {
  b.receive(msg({ t: "ready", route, mode: "host", v: 1, ...(state !== undefined ? { state } : {}) }));
}
function push(b: HostBinding, route: string, o: Record<string, unknown> = {}) {
  b.receive(msg({ t: "push", route, user: true, ack: 0, ...o }));
}
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  start("/products/42?lang=zh");
});
afterEach(() => {
  vi.useRealTimers();
});

describe("route binding core", () => {
  test("the route comes from the host URL; the seed carries it", () => {
    const { b, inst } = bind({ path: "/products", hostParams: ["lang"] });
    expect(b.key).toBe("path:/products");
    expect(b.route).toBe("/42");
    const seed = decodeFrameName(inst.name)!.seed!;
    expect(seed).toMatchObject({ route: "/42", i: 0, length: 1, host: "https://host.test", mode: "host" });
    expect(b.hostUrlFor("/7?q=1")).toBe("/products/7?lang=zh&q=1");
    expect(b.routeFor("/products/9?lang=en&app.lang=fr")).toBe("/9?lang=fr");
  });

  test("ready is answered with sync; a different first route replaces the host entry", () => {
    const { b, inst } = bind({ path: "/products" });
    ready(b, "/42/");
    expect(inst.posts[0]).toMatchObject({ t: "sync", i: 0, length: 1, seq: 0 });
    expect(history.calls).toEqual(["replace /products/42/?lang=zh"]);
    expect(history.entries.length).toBe(1);
    expect(b.route).toBe("/42/");
  });

  test("push makes a host entry with the binding's slot; its own echo is no pop", () => {
    const { b, inst } = bind({ path: "/products" });
    ready(b, "/42");
    push(b, "/43", { state: { k: 1 }, scroll: { x: 0, y: 120 } });
    expect(history.url).toBe("/products/43?lang=zh");
    expect(history.index).toBe(1);
    const slot = history.entries[1]!.state!.b["path:/products"]!;
    expect(slot).toMatchObject({ app: "a", route: "/43", state: { k: 1 }, i: 1 });
    // The entry left keeps the scroll position.
    expect(history.entries[0]!.state!.b["path:/products"]!.scroll).toEqual({ x: 0, y: 120 });
    expect(inst.posts.filter((p) => p.t === "pop")).toEqual([]);
    expect(inst.last()).toMatchObject({ t: "sync", i: 1, length: 2 });
    expect(inst.routes.at(-1)).toEqual(["/43", { kind: "push", hostUrl: "/products/43?lang=zh" }]);
    expect(decodeFrameName(inst.name)!.seed).toMatchObject({ route: "/43", state: { k: 1 }, i: 1, length: 2 });
  });

  test("a push without user input on either side becomes a replace", () => {
    const { b } = bind({ path: "/products" });
    ready(b, "/42");
    push(b, "/43", { user: false });
    expect(history.entries.length).toBe(1);
    expect(history.url).toBe("/products/43?lang=zh");
    expect(b.diagnostics().counts["unattended-push"]).toBe(1);
    env.input();
    push(b, "/44", { user: false });
    expect(history.entries.length).toBe(2);
  });

  test("pushes over the rate limit become replaces", () => {
    const { b } = bind({ path: "/products" });
    ready(b, "/42");
    for (let i = 0; i < 40; i++) push(b, "/p" + i);
    expect(history.entries.length).toBe(31);
    expect(b.diagnostics().counts["rate-limited"]).toBe(10);
    env.t += 1000;
    push(b, "/later");
    expect(history.entries.length).toBe(32);
  });

  test("traversal: a pop with the entry's state, seq counted; reports with an old ack are dropped", () => {
    const { b, inst } = bind({ path: "/products" });
    ready(b, "/42", { s: 0 });
    push(b, "/43", { state: { s: 1 } });
    history.traverse(-1);
    expect(inst.last("pop")).toMatchObject({ t: "pop", route: "/42", seq: 1, cause: "traverse", i: 0, length: 2 });
    expect(b.route).toBe("/42");
    // In flight when the user went back:
    push(b, "/44", { ack: 0 });
    expect(history.entries.length).toBe(2);
    expect(b.diagnostics().counts["stale-ack"]).toBe(1);
    history.traverse(1);
    expect(inst.last("pop")).toMatchObject({ route: "/43", state: { s: 1 }, seq: 2 });
  });

  test("a slot whose route does not match the URL is dropped", () => {
    const { b, inst } = bind({ path: "/products" });
    ready(b, "/42");
    push(b, "/43", { state: { s: 1 } });
    history.entries[1]!.url = "/products/99";
    history.traverse(-1);
    history.traverse(1);
    expect(inst.last("pop")).toMatchObject({ route: "/99", state: null });
    expect(b.diagnostics().counts["slot-mismatch"]).toBe(1);
  });

  test("the host navigating under the binding: a pop with cause host, and the entry gets a slot", () => {
    const { b, inst } = bind({ path: "/products" });
    ready(b, "/42");
    history.hostNavigate("/products/7?lang=zh");
    expect(inst.last("pop")).toMatchObject({ route: "/7", cause: "host", i: 1 });
    expect(history.entries[1]!.state!.b["path:/products"]!.route).toBe("/7");
    // Leaving the binding's path is not the binding's business.
    history.hostNavigate("/other");
    expect(inst.posts.filter((p) => p.t === "pop").length).toBe(1);
  });

  test("go is clamped to the entries the page's bindings made, and queued while a traversal runs", async () => {
    history.entries.unshift({ url: "/before" });
    history.index = 1;
    const { b } = bind({ path: "/products" });
    ready(b, "/42");
    push(b, "/43");
    push(b, "/44");
    b.receive(msg({ t: "go", delta: -5, ack: 0 }));
    expect(history.calls.at(-1)).toBe("go -2");
    // Queued until the traversal is done, then sent.
    b.receive(msg({ t: "go", delta: 1, ack: 0 }));
    expect(history.calls.at(-1)).toBe("go -2");
    await tick();
    expect(history.calls.slice(-2)).toEqual(["go -2", "go 1"]);
    expect(history.index).toBe(2);
    expect(b.diagnostics().counts["go-clamped"]).toBe(1);
  });

  test("allowLeave lets go past the bindings' entries", () => {
    const { b } = bind({ path: "/products", allowLeave: true });
    ready(b, "/42");
    b.receive(msg({ t: "go", delta: -1, ack: 0 }));
    expect(history.calls.at(-1)).toBe("go -1");
  });

  test("replaces are merged", () => {
    vi.useFakeTimers();
    const { b } = bind({ path: "/products" });
    ready(b, "/42");
    history.calls = [];
    for (let i = 0; i < 5; i++) b.receive(msg({ t: "replace", route: "/42?n=" + i, ack: 0 }));
    expect(history.calls).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(history.calls).toEqual(["replace /products/42?lang=zh&n=4"]);
  });

  test("a late document is sent the pop again, at most three times", () => {
    const { b, inst } = bind({ path: "/products" });
    ready(b, "/42");
    push(b, "/43");
    history.traverse(-1);
    const pops = () => inst.posts.filter((p) => p.t === "pop").length;
    for (let i = 0; i < 5; i++) ready(b, "/43");
    expect(pops()).toBe(4);
    expect(history.url).toBe("/products/42?lang=zh");
    ready(b, "/42");
    expect(b.diagnostics().counts["late-document"]).toBe(5);
  });

  test("routes outside the scope or refused by the filter leave the host URL as it is", () => {
    const { b } = bind({ path: "/products", scope: "/app", filter: (r) => !r.includes("secret"), hostParams: [] });
    expect(b.hostUrlFor("/app/1")).toBe("/products/1");
    expect(b.route).toBe("/app/42?lang=zh");
    ready(b, "/app/42?lang=zh");
    push(b, "/login");
    push(b, "/app/secret");
    push(b, "//evil.test/x");
    expect(history.entries.length).toBe(1);
    expect(b.diagnostics().counts).toEqual({ "out-of-scope": 1, filtered: 1, "invalid-route": 1 });
  });

  test("large states go to the side table; too large ones are dropped", () => {
    const { b, inst } = bind({ path: "/products" });
    ready(b, "/42");
    const big = "x".repeat(STATE_LIMITS.inlineBytes);
    push(b, "/43", { state: { big } });
    const slot = history.entries[1]!.state!.b["path:/products"]!;
    expect(slot.state).toBeUndefined();
    expect(slot.ref).toMatch(/^graft:bind:path:\/products:/);
    // The seed cannot carry it either: the sync after ready does.
    expect(decodeFrameName(inst.name)!.seed!.ref).toBe(true);
    ready(b, "/43");
    expect(inst.last("sync").state).toEqual({ big });
    // A message over the limit is dropped whole.
    push(b, "/44", { state: { huge: "x".repeat(STATE_LIMITS.sideBytes) } });
    expect(history.entries.length).toBe(2);
    expect(b.diagnostics().counts["too-large"]).toBe(1);
    push(b, "/44");
    history.traverse(-1);
    expect(inst.last("pop").state).toEqual({ big });
  });

  test("no ready in time: the binding mirrors the app's reported route, or is released", () => {
    vi.useFakeTimers();
    const one = bind({ path: "/products" });
    vi.advanceTimersByTime(1000);
    expect(one.b.diagnostics().shim).toBe("mirror");
    one.b.appReported("/50");
    expect(history.url).toBe("/products/50?lang=zh");
    expect(history.entries.length).toBe(1);
    history.traverse(0);
    history.hostNavigate("/products/51");
    expect(one.inst.replaced).toEqual(["/51"]);
    one.b.release();
    const two = bind({ param: "p", fallback: "refuse" });
    vi.advanceTimersByTime(1000);
    expect(two.b.released).toBe(true);
    expect(table.entries).toEqual([]);
  });

  test("release stops following the host and disposes the adapter", () => {
    const { b, inst } = bind({ path: "/products" });
    b.release();
    history.hostNavigate("/products/7");
    expect(inst.posts).toEqual([]);
    expect(history.disposed).toBe(1);
    expect(table.entries).toEqual([]);
  });
});

describe("bindings on one page", () => {
  test("one path binding (nested paths conflict), one binding per parameter", () => {
    bind({ path: "/products" });
    expect(() => bind({ path: "/products/archive" })).toThrow(expect.objectContaining({ code: "E_EXISTS", detail: { key: "path:/products", holder: { appId: "a", instanceId: expect.any(String) } } }));
    bind({ param: "chat" });
    expect(() => bind({ param: "chat" })).toThrow(expect.objectContaining({ code: "E_EXISTS" }));
    bind({ param: "panel" });
    expect(table.entries.map((e) => e.key)).toEqual(["path:/products", "param:chat", "param:panel"]);
  });

  test("a param binding's parameter is the host's for the path binding", () => {
    start("/products/42?chat=%2Fc");
    const p = bind({ path: "/products" });
    const c = bind({ param: "chat" }, "chat");
    expect(c.b.route).toBe("/c");
    expect(p.b.hostUrlFor("/43?chat=mine")).toBe("/products/43?chat=%2Fc&app.chat=mine");
    expect(p.b.routeFor("/products/43?chat=%2Fc&app.chat=mine")).toBe("/43?chat=mine");
  });

  test("each binding changes its part; the others' slots are copied; only changed bindings get a pop", () => {
    start("/dash");
    const p = bind({ path: "/dash" });
    const c = bind({ param: "chat" }, "chat");
    ready(p.b, "/");
    ready(c.b, "/");
    push(c.b, "/room/1");
    expect(history.url).toBe("/dash?chat=%2Froom%2F1");
    push(p.b, "/orders");
    expect(history.url).toBe("/dash/orders?chat=%2Froom%2F1");
    expect(Object.keys(history.entries[2]!.state!.b).sort()).toEqual(["param:chat", "path:/dash"]);
    expect(history.entries[2]!.state!.b["param:chat"]!.id).toBe(history.entries[1]!.state!.b["param:chat"]!.id);
    history.traverse(-1);
    expect(p.inst.last("pop")).toMatchObject({ route: "/" });
    expect(c.inst.posts.filter((x) => x.t === "pop")).toEqual([]);
    history.traverse(-1);
    expect(c.inst.last("pop")).toMatchObject({ route: "/" });
    expect(table.index).toBe(0);
    // The app at its root drops its parameter.
    history.traverse(2);
    push(c.b, "/", { ack: 2 });
    expect(history.url).toBe("/dash/orders");
  });

  test("an invalid parameter value is the app's root", () => {
    start("/dash?chat=nope");
    const c = bind({ param: "chat" });
    expect(c.b.route).toBe("/");
    expect(c.b.diagnostics().counts["invalid-route"]).toBe(1);
  });
});
