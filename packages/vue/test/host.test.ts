// @vitest-environment happy-dom
import { mount, flushPromises } from "@vue/test-utils";
import { defineComponent, h, nextTick, ref } from "vue";
import { describe, expect, test } from "vitest";
import type { GraftHost } from "@graftweb/host";
import { GraftApp, GraftHostProvider, useHostMethod, useInstance } from "../src/host.js";
import { FakeHost, type FakeInstance } from "../../host/test/fake-host.js";

const tick = () => new Promise((r) => setTimeout(r, 5));
const only = (host: FakeHost) => [...host.instances.values()][0] as FakeInstance;
const withHost = (host: FakeHost, child: () => unknown) =>
  mount(defineComponent({ render: () => h(GraftHostProvider, { host: host as unknown as GraftHost }, { default: child }) }), { attachTo: document.body });

describe("<GraftApp>", () => {
  test("mounts into its container and shows the fallback until ready", async () => {
    const host = new FakeHost();
    const w = withHost(host, () => h(GraftApp, { appId: "com.acme.report", params: { id: "1" }, route: "/r" }, { fallback: () => h("p", "loading") }));
    await nextTick();
    expect(host.mounts).toHaveLength(1);
    expect(host.mounts[0]).toMatchObject({ appId: "com.acme.report", opts: { params: { id: "1" }, route: "/r" } });
    expect((host.mounts[0]!.container as HTMLElement).closest("[data-graft-app]")?.getAttribute("data-graft-app")).toBe("com.acme.report");
    expect(w.text()).toContain("loading");
    only(host).setState("ready");
    await nextTick();
    expect(w.text()).not.toContain("loading");
    w.unmount();
  });

  test("the root keeps the class and style it is given: no position of its own", async () => {
    const host = new FakeHost();
    const w = withHost(host, () => h(GraftApp, { appId: "a", class: "absolute inset-0", style: { top: "4px" } }, { fallback: () => h("p", "loading") }));
    await nextTick();
    const root = (host.mounts[0]!.container as HTMLElement).closest("[data-graft-app]") as HTMLElement;
    expect(root.className).toBe("absolute inset-0");
    expect(root.style.position).toBe("");
    expect(root.style.top).toBe("4px");
    const overlay = w.find("p").element.parentElement!;
    expect(overlay.style.position).toBe("absolute");
    expect(overlay.parentElement).toBe((host.mounts[0]!.container as HTMLElement).parentElement);
    expect((overlay.parentElement as HTMLElement).style.position).toBe("relative");
    w.unmount();
  });

  test("frame gives the iframe's class and style; a change goes to the instance", async () => {
    const host = new FakeHost();
    const dark = ref(false);
    const w = withHost(host, () => h(GraftApp, { appId: "a", frame: { className: dark.value ? "rounded dark" : "rounded", style: { colorScheme: dark.value ? "dark" : "light" } } }));
    await nextTick();
    expect(host.mounts[0]!.opts.frame).toEqual({ className: "rounded", style: { "color-scheme": "light" } });
    dark.value = true;
    await nextTick();
    await nextTick();
    expect(only(host).calls).toEqual(['frame:{"className":"rounded dark","style":{"color-scheme":"dark"}}']);
    w.unmount();
  });

  test("autoHeight goes to mount", async () => {
    const host = new FakeHost();
    withHost(host, () => h(GraftApp, { appId: "a", autoHeight: true }));
    await nextTick();
    expect(host.mounts[0]!.opts).toMatchObject({ autoHeight: true });
  });

  test("unmount ends the instance after a tick; keepAlive hibernates and resumes the same instance", async () => {
    const host = new FakeHost();
    const w = withHost(host, () => h(GraftApp, { appId: "a" }));
    await nextTick();
    w.unmount();
    await tick();
    expect(only(host).calls).toContain("terminate");

    const host2 = new FakeHost();
    const w2 = withHost(host2, () => h(GraftApp, { appId: "a", keepAlive: true }));
    await nextTick();
    expect(host2.mounts[0]!.opts).toMatchObject({ instanceId: "a", keepAlive: true });
    w2.unmount();
    await tick();
    expect(only(host2).calls).toEqual(["hibernate"]);
    const w3 = withHost(host2, () => h(GraftApp, { appId: "a", keepAlive: true }));
    await nextTick();
    expect(host2.instances.size).toBe(1);
    expect(only(host2).calls).toContain("resume");
    w3.unmount();
  });

  test("params and route changes go to the instance; the app's route changes come back", async () => {
    const host = new FakeHost();
    const id = ref("1");
    const route = ref("/a");
    const routes: string[] = [];
    const w = withHost(host, () => h(GraftApp, { appId: "a", params: { id: id.value }, route: route.value, onRouteChange: (r: string) => routes.push(r) }));
    await nextTick();
    id.value = "2";
    route.value = "/b";
    await nextTick();
    await nextTick();
    expect(only(host).calls).toEqual(['setParams:{"id":"2"}', "navigate:/b"]);
    only(host).fire("navigate", "/c");
    expect(routes).toEqual(["/c"]);
    w.unmount();
  });

  test("a crash shows the error slot; retry resumes; autoRestart retries first", async () => {
    const host = new FakeHost();
    const w = withHost(host, () =>
      h(GraftApp, { appId: "a", autoRestart: 1 }, { error: ({ error, retry }: { error: unknown; retry: () => void }) => h("button", { onClick: retry }, String((error as Error).message)) }),
    );
    await nextTick();
    only(host).setState("crashed", new Error("boom"));
    await tick();
    expect(only(host).calls).toEqual(["resume"]);
    only(host).setState("crashed", new Error("boom again"));
    await tick();
    await nextTick();
    expect(w.text()).toContain("boom again");
    await w.find("button").trigger("click");
    await nextTick();
    expect(only(host).calls).toEqual(["resume", "resume"]);
    expect(w.text()).not.toContain("boom again");
    w.unmount();
  });
});

describe("host composables", () => {
  test("useHostMethod exposes while mounted; useInstance follows instances", async () => {
    const host = new FakeHost();
    let seen: unknown;
    const Probe = defineComponent({
      setup() {
        useHostMethod("erp.ping", () => "pong");
        const { instance } = useInstance("a");
        return () => h("p", instance.value ? "has" : "none");
      },
    });
    const w = withHost(host, () => [h(Probe), h(GraftApp, { appId: "a" })]);
    await flushPromises();
    await nextTick();
    expect(host.methods.has("erp.ping")).toBe(true);
    seen = w.text();
    expect(seen).toContain("has");
    w.unmount();
    expect(host.methods.has("erp.ping")).toBe(false);
  });

  test("the provider creates and disposes a host from options, with fallback and error slots", async () => {
    const w = mount(GraftHostProvider, { props: {}, slots: { error: ({ error }: { error: unknown }) => h("p", String((error as Error).message)) } });
    await nextTick();
    expect(w.text()).toContain("needs options or host");
    w.unmount();
  });
});

describe("<GraftApp bind>", () => {
  const adapter = { current: () => ({ pathname: "/", search: "", hash: "" }), navigate() {}, listen: () => () => {} };

  test("mounts bound; a change of options binds again; unmounting releases the binding", async () => {
    const host = new FakeHost();
    const bind = ref<Record<string, unknown> | undefined>({ path: "/products", adapter });
    const n = ref(0);
    const w = withHost(host, () => h(GraftApp, { appId: "a", bind: bind.value as never, "data-n": n.value }));
    await nextTick();
    expect(host.mounts[0]!.opts).toMatchObject({ bind: { path: "/products" } });
    bind.value = { path: "/products", adapter };
    n.value++;
    await nextTick();
    expect(host.binds).toHaveLength(1);
    bind.value = { param: "panel", adapter };
    await nextTick();
    await tick();
    expect(host.binds.map((b) => b.opts.param ?? b.opts.path)).toEqual(["/products", "panel"]);
    bind.value = undefined;
    await nextTick();
    await tick();
    expect(only(host).binding).toBeNull();
    bind.value = { param: "panel", adapter };
    await nextTick();
    w.unmount();
    await tick();
    expect(only(host).calls.slice(-2)).toEqual(["release:param:panel", "terminate"]);
  });

  test("history goes to mount", async () => {
    const host = new FakeHost();
    const w = withHost(host, () => h(GraftApp, { appId: "a", history: "isolated" }));
    await nextTick();
    expect(host.mounts[0]!.opts).toMatchObject({ history: "isolated" });
    w.unmount();
  });
});

