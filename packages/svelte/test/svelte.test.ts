// @vitest-environment happy-dom
import { get, writable } from "svelte/store";
import { describe, expect, test } from "vitest";
import type { GraftHost } from "@graftweb/host";
import type { GraftApp as GraftAppType } from "@graftweb/app";
import { GraftApp } from "../../app/src/app.js";
import { createStandaloneEndpoint } from "../../app/src/standalone.js";
import { FakeHost, type FakeInstance } from "../../host/test/fake-host.js";
import { graftApp, hostMethod, instanceOf, instanceState } from "../src/host.js";
import { contextStore, graftContext, graftMethod, graftRouteSync, onGraftEvent, storageFile, GRAFT_APP } from "../src/app.js";

const tick = () => new Promise((r) => setTimeout(r, 5));
const only = (h: FakeHost) => [...h.instances.values()][0] as FakeInstance;
const asHost = (h: FakeHost) => h as unknown as GraftHost;
const standalone = () => new GraftApp(createStandaloneEndpoint({ appId: "a" }), { autoRoute: false, diagnostics: false });
const asApp = (a: unknown) => a as GraftAppType;

describe("use:graftApp", () => {
  test("mounts into the element, follows state, applies params and route, ends on destroy", () => {
    const host = new FakeHost();
    const node = document.createElement("div");
    const states: string[] = [];
    const routes: string[] = [];
    const action = graftApp(node, { host: asHost(host), appId: "com.acme.report", params: { id: "1" }, route: "/r", onStateChange: (s) => states.push(s), onRouteChange: (r) => routes.push(r) });
    expect(host.mounts[0]).toMatchObject({ appId: "com.acme.report", container: node, opts: { params: { id: "1" }, route: "/r" } });
    expect(node.dataset.graftApp).toBe("com.acme.report");
    only(host).setState("ready");
    expect(node.dataset.state).toBe("ready");
    action.update({ host: asHost(host), appId: "com.acme.report", params: { id: "2" }, route: "/b" });
    expect(only(host).calls).toEqual(['setParams:{"id":"2"}', "navigate:/b"]);
    action.update({ host: asHost(host), appId: "com.acme.report", params: { id: "2" }, route: "/b", onRouteChange: (r) => routes.push(r) });
    only(host).fire("navigate", "/c");
    expect(routes).toEqual(["/c"]);
    expect(states).toEqual(["ready"]);
    action.destroy();
    expect(only(host).calls).toContain("terminate");
  });

  test("frame gives the iframe's class and style; a change goes to the instance", () => {
    const host = new FakeHost();
    const node = document.createElement("div");
    const p = (dark: boolean) => ({ host: asHost(host), appId: "a", title: "A", frame: { className: "rounded", style: { colorScheme: dark ? "dark" : "light" } } });
    const action = graftApp(node, p(false));
    expect(host.mounts[0]!.opts.frame).toEqual({ title: "A", className: "rounded", style: { "color-scheme": "light" } });
    action.update(p(false));
    expect(only(host).calls).toEqual([]);
    action.update(p(true));
    expect(only(host).calls).toEqual(['frame:{"title":"A","className":"rounded","style":{"color-scheme":"dark"}}']);
    action.destroy();
  });

  test("autoHeight goes to mount", () => {
    const host = new FakeHost();
    graftApp(document.createElement("div"), { host: asHost(host), appId: "a", autoHeight: { max: 400 } });
    expect(host.mounts[0]!.opts).toMatchObject({ autoHeight: { max: 400 } });
  });

  test("keepAlive hibernates; a new appId is a new instance; autoRestart then onCrash", async () => {
    const host = new FakeHost();
    const node = document.createElement("div");
    const a = graftApp(node, { host: asHost(host), appId: "a", keepAlive: true });
    expect(host.mounts[0]!.opts).toMatchObject({ instanceId: "a", keepAlive: true });
    a.destroy();
    expect(only(host).calls).toEqual(["hibernate"]);

    const host2 = new FakeHost();
    const crashes: unknown[] = [];
    const b = graftApp(node, { host: asHost(host2), appId: "x", autoRestart: 1, onCrash: (e) => crashes.push(e) });
    only(host2).setState("crashed", new Error("boom"));
    await tick();
    expect(only(host2).calls).toEqual(["resume"]);
    only(host2).setState("crashed", new Error("again"));
    await tick();
    expect(crashes).toHaveLength(1);
    b.update({ host: asHost(host2), appId: "y" });
    expect(host2.mounts.map((m) => m.appId)).toEqual(["x", "y"]);
    b.destroy();
  });
});

describe("host stores", () => {
  test("instanceState and instanceOf follow the host", () => {
    const host = new FakeHost();
    const of = instanceOf("a", asHost(host));
    const seen: unknown[] = [];
    const off = of.subscribe((i) => seen.push(i?.appId));
    const inst = host.mount("a", null);
    const state = instanceState(inst as never);
    const states: unknown[] = [];
    const offState = state.subscribe((s) => states.push(s));
    inst.setState("ready");
    expect(seen).toEqual([undefined, "a"]);
    expect(states).toEqual(["loading", "ready"]);
    off();
    offState();
    const offMethod = hostMethod("erp.ping", () => "pong", undefined, asHost(host));
    expect(host.methods.has("erp.ping")).toBe(true);
    offMethod();
    expect(host.methods.has("erp.ping")).toBe(false);
  });
});

describe("app helpers", () => {
  test("methods, events and the context map", async () => {
    const app = standalone();
    const off = graftMethod("x.add", (a: number, b: number) => a + b, undefined, asApp(app));
    app.ready();
    await expect(app.call("a", "x.add", 2, 3)).resolves.toBe(5);
    const got: unknown[] = [];
    const unsub = onGraftEvent("x.ping", (p) => void got.push(p), undefined, asApp(app));
    await app.emit("x.ping", 1, { await: true });
    unsub();
    await app.emit("x.ping", 2, { await: true });
    expect(got).toEqual([1]);
    off();
    expect(graftContext(asApp(app)).get(GRAFT_APP)).toBe(app);
    expect(get(contextStore(asApp(app))).appId).toBe("a");
  });

  test("storageFile reads, saves and follows file.watch while subscribed", async () => {
    let content: string | undefined = "first";
    let watcher: (() => void) | undefined;
    const file = {
      exists: async () => content !== undefined,
      readText: async () => content!,
      writeText: async (t: string) => {
        content = t;
      },
      watch: (cb: () => void) => {
        watcher = cb;
        return Object.assign(() => (watcher = undefined), { subscribed: Promise.resolve(), onRevoked() {} });
      },
    };
    const app = { storage: { app: async () => ({ file: () => file }), shared: async () => ({ file: () => file }) } };
    const notes = storageFile("app", "notes.txt", asApp(app));
    const values: (string | undefined)[] = [];
    const off = notes.subscribe((v) => values.push(v.loading ? "loading" : v.text));
    await tick();
    await notes.save("second");
    content = "from another tab";
    watcher!();
    await tick();
    expect(values).toEqual(["loading", "first", "second", "from another tab"]);
    off();
    expect(watcher).toBeUndefined();
  });

  test("graftRouteSync reports the location store and navigates when the host asks", () => {
    const reported: string[] = [];
    let onNav: ((r: string) => void) | undefined;
    const app = {
      reportRoute: (r: string) => reported.push(r),
      onNavigate: (fn: (r: string) => void) => {
        onNav = fn;
        return () => (onNav = undefined);
      },
    };
    const location = writable("/a");
    const navigated: string[] = [];
    const off = graftRouteSync(location, (to) => navigated.push(to), asApp(app));
    location.set("/b");
    onNav!("/c");
    expect(reported).toEqual(["/a", "/b"]);
    expect(navigated).toEqual(["/c"]);
    off();
    expect(onNav).toBeUndefined();
  });
});

describe("use:graftApp bind", () => {
  const adapter = { current: () => ({ pathname: "/", search: "", hash: "" }), navigate() {}, listen: () => () => {} };
  test("mounts bound, binds again on a change, releases on destroy", async () => {
    const host = new FakeHost();
    const node = document.createElement("div");
    const action = graftApp(node, { host: asHost(host), appId: "a", bind: { path: "/p", adapter } });
    expect(host.mounts[0]!.opts).toMatchObject({ bind: { path: "/p" } });
    action.update({ host: asHost(host), appId: "a", bind: { path: "/p", adapter } });
    expect(host.binds).toHaveLength(1);
    action.update({ host: asHost(host), appId: "a", bind: { param: "x", adapter } });
    await tick();
    expect(host.binds).toHaveLength(2);
    action.update({ host: asHost(host), appId: "a" });
    await tick();
    expect(only(host).binding).toBeNull();
    // Destroyed while the bind is still loading: released after it.
    action.update({ host: asHost(host), appId: "a", bind: { param: "x", adapter } });
    action.destroy();
    expect(only(host).calls).not.toContain("terminate");
    await tick();
    expect(only(host).calls.slice(-2)).toEqual(["release:param:x", "terminate"]);
    expect(() => graftApp(document.createElement("div"), { host: asHost(host), appId: "b", route: "/r", bind: { path: "/q" } })).toThrow(/bind or route/);
  });
});

