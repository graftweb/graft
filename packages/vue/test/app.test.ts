// @vitest-environment happy-dom
import { mount, flushPromises } from "@vue/test-utils";
import { defineComponent, h, nextTick, ref } from "vue";
import { describe, expect, test } from "vitest";
import { GraftApp } from "../../app/src/app.js";
import { createStandaloneEndpoint } from "../../app/src/standalone.js";
import type { GraftApp as GraftAppType } from "@graftweb/app";
import { GraftProvider, useGraft, useGraftEvent, useGraftMethod, useGraftRouteSync, useStorageFile } from "../src/app.js";

const tick = () => new Promise((r) => setTimeout(r, 5));
const standalone = () => new GraftApp(createStandaloneEndpoint({ appId: "a" }), { autoRoute: false, diagnostics: false });
const asApp = (a: unknown) => a as GraftAppType;
const withApp = (app: unknown, child: () => unknown) => mount(defineComponent({ render: () => h(GraftProvider, { app: asApp(app) }, { default: child }) }));

describe("<GraftProvider>", () => {
  test("children register methods before ready() is called", async () => {
    const app = standalone();
    const order: string[] = [];
    const ready = app.ready.bind(app);
    app.ready = () => {
      order.push("ready");
      ready();
    };
    const Child = defineComponent({
      setup() {
        useGraftMethod("x.add", (a: number, b: number) => a + b);
        order.push("setup");
        return () => h("p", "child");
      },
    });
    const w = withApp(app, () => h(Child));
    await nextTick();
    expect(w.text()).toContain("child");
    expect(order).toEqual(["setup", "ready"]);
    await expect(app.call("a", "x.add", 2, 3)).resolves.toBe(5);
    w.unmount();
  });

  test("useGraftEvent receives events while mounted", async () => {
    const app = standalone();
    const got: unknown[] = [];
    const Listen = defineComponent({
      setup() {
        useGraftEvent("x.ping", (p) => void got.push(p));
        return () => null;
      },
    });
    const w = withApp(app, () => h(Listen));
    await app.emit("x.ping", 1, { await: true });
    w.unmount();
    await app.emit("x.ping", 2, { await: true });
    expect(got).toEqual([1]);
  });

  test("useGraft outside a provider throws", () => {
    const Bad = defineComponent({ setup: () => (useGraft(), () => null) });
    expect(() => mount(Bad)).toThrow(/no GraftProvider/);
  });
});

describe("useStorageFile", () => {
  test("reads, saves and follows changes through file.watch", async () => {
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
    const app = { storage: { app: async () => ({ file: () => file }), shared: async () => ({ file: () => file }) }, ready() {} };
    let save: ((t: string) => Promise<void>) | undefined;
    const Notes = defineComponent({
      setup() {
        const f = useStorageFile("app", "notes.txt");
        save = f.save;
        return () => h("p", f.loading.value ? "loading" : f.text.value);
      },
    });
    const w = withApp(app, () => h(Notes));
    await flushPromises();
    await tick();
    expect(w.text()).toBe("first");
    await save!("second");
    await nextTick();
    expect(w.text()).toBe("second");
    content = "from another tab";
    watcher!();
    await tick();
    await nextTick();
    expect(w.text()).toBe("from another tab");
    w.unmount();
    expect(watcher).toBeUndefined();
  });
});

describe("useGraftRouteSync", () => {
  test("reports vue-router's route and navigates when the host asks", async () => {
    const reported: string[] = [];
    let onNav: ((r: string) => void) | undefined;
    const app = {
      ready() {},
      reportRoute: (r: string) => reported.push(r),
      onNavigate: (fn: (r: string) => void) => {
        onNav = fn;
        return () => (onNav = undefined);
      },
    };
    const currentRoute = ref({ fullPath: "/a" });
    const pushed: string[] = [];
    const router = { currentRoute, push: (to: string) => pushed.push(to) };
    const Sync = defineComponent({ setup: () => (useGraftRouteSync(router), () => null) });
    const w = withApp(app, () => h(Sync));
    await nextTick();
    currentRoute.value = { fullPath: "/b" };
    await nextTick();
    onNav!("/c");
    expect(reported).toEqual(["/a", "/b"]);
    expect(pushed).toEqual(["/c"]);
    w.unmount();
    expect(onNav).toBeUndefined();
  });
});
