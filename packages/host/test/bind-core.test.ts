import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { decodeFrameName, type HistoryHostMessage } from "@graftweb/protocol";
import { HostBinding, type BindingContext, type BoundInstance, type NavigateInfo } from "../src/bind/binding.js";
import { BindingTable } from "../src/bind/table.js";
import { STATE_LIMITS } from "../src/bind/state.js";
import type { BindOptions } from "../src/bind/types.js";
import { FakeEnv, FakeHistory } from "./bind-fakes.js";
import { createBindingController } from "../src/bind/controller.js";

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
  titles: string[] = [];
  reportTitle(t: string) {
    this.titles.push(t);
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

  test("the seed asks for titles; the shim's title messages reach the instance and leave the history alone", () => {
    const { b, inst } = bind({ path: "/products" });
    expect(decodeFrameName(inst.name)!.seed!.titles).toBe(true);
    ready(b, "/42");
    const before = [...history.calls];
    b.receive(msg({ t: "title", title: "Orders" }));
    b.receive(msg({ t: "title", title: "x".repeat(600) }));
    expect(inst.titles).toEqual(["Orders", "x".repeat(500)]);
    expect(history.calls).toEqual(before);
    expect(b.diagnostics().counts).toEqual({});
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
    for (let i = 0; i < 20; i++) one.b.appReported("/" + (31 + i));
    expect(history.url).toBe("/products/42?lang=zh");
    vi.advanceTimersByTime(100);
    // Merged: one replace for the lot.
    expect(history.calls).toEqual(["replace /products/50?lang=zh"]);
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

  test("messages over the per-second limit: the last route still reaches the host, as a replace", () => {
    vi.useFakeTimers();
    const { b } = bind({ path: "/products" });
    ready(b, "/42");
    for (let i = 0; i < 120; i++) b.receive(msg({ t: "replace", route: "/n/" + i, ack: 0 }));
    vi.advanceTimersByTime(1001);
    expect(history.url).toBe("/products/n/119?lang=zh");
    // ready and 99 replaces in the second; the other 21 merged.
    expect(b.diagnostics().counts["message-flood"]).toBe(21);
  });

  test("a new document's first push counts as its shim's start", () => {
    vi.useFakeTimers();
    const { b, inst } = bind({ path: "/products" });
    push(b, "/43", { arrived: true });
    b.frameLoaded();
    vi.advanceTimersByTime(1000);
    expect(b.diagnostics().shim).toBe("active");
    expect(inst.posts.filter((p) => (p as { seed?: unknown }).seed)).toEqual([]);
  });

  test("a slot's ref names only the binding's own side table entries", () => {
    const { b, inst } = bind({ path: "/products" });
    ready(b, "/42");
    env.store.set("graft:bind:#index", JSON.stringify([{ k: "x", b: "y", n: 1 }]));
    push(b, "/43");
    const g = history.entries[1]!.state!;
    g.b["path:/products"]!.ref = "graft:bind:#index";
    push(b, "/44");
    history.traverse(-1);
    expect(inst.last("pop")).toMatchObject({ route: "/43", state: null });
  });

  test('hostNavigation "reload": an entry without app state is loaded in place, not popped', () => {
    const { b, inst } = bind({ path: "/products", hostNavigation: "reload" });
    ready(b, "/42", { r: 42 });
    push(b, "/43", { state: { r: 43 } });
    history.hostNavigate("/products/7?lang=zh");
    expect(inst.replaced).toEqual(["/7"]);
    expect(inst.posts.filter((p) => p.t === "pop")).toEqual([]);
    // The old document's last words are late; the new one's ready is the route's.
    push(b, "/stale");
    expect(history.url).toBe("/products/7?lang=zh");
    ready(b, "/7");
    b.receive(msg({ t: "replace", route: "/7", state: { r: 7 }, ack: 0 }));
    vi.useFakeTimers();
    push(b, "/8");
    vi.useRealTimers();
    expect(history.url).toBe("/products/8?lang=zh");
    // Back to an entry with the router's state: a pop as usual.
    history.traverse(-2);
    expect(inst.last("pop")).toMatchObject({ route: "/43", state: { r: 43 } });
    expect(inst.replaced).toEqual(["/7"]);
    expect(b.diagnostics().counts["late-document"]).toBe(1);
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

describe("binding controller", () => {
  test("drives a frame without a host", () => {
    const posts: unknown[] = [];
    const frame = { name: "", contentWindow: { postMessage: (m: unknown, o: string) => posts.push([(m as { t: string }).t, o]) } };
    const routes: string[] = [];
    const log: string[] = [];
    const c = createBindingController({
      appId: "a",
      instanceId: "i1",
      origin: "https://a.run.test",
      frame,
      options: { path: "/products", adapter: history },
      env,
      table,
      logger,
      onRoute: (r) => routes.push(r),
      onLog: (e) => log.push(e.dir + " " + e.t),
    });
    frame.name = c.frameName();
    c.frameCreated();
    expect(decodeFrameName(frame.name)!.seed!.route).toBe("/42?lang=zh");
    c.receive(msg({ t: "ready", route: "/42?lang=zh", mode: "host", v: 1 }));
    c.receive(msg({ t: "push", route: "/43", user: true, ack: 0 }));
    expect(history.url).toBe("/products/43");
    expect(routes).toEqual(["/43"]);
    expect(posts).toEqual([["sync", "https://a.run.test"], ["sync", "https://a.run.test"]]);
    expect(log).toEqual(["in ready", "out sync", "in push", "out sync"]);
    c.dispose();
    expect(table.entries).toEqual([]);
  });
});
