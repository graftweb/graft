// @vitest-environment happy-dom
import { afterEach, describe, expect, test } from "vitest";
import { defineGraftElement } from "../src/element.js";
import type { GraftHost } from "../src/host.js";
import { FakeHost, type FakeInstance } from "./fake-host.js";

const tick = () => new Promise((r) => setTimeout(r, 5));
const host = new FakeHost();
defineGraftElement(host as unknown as GraftHost, "graft-app-test");
const only = () => [...host.instances.values()].at(-1) as FakeInstance;

afterEach(() => {
  document.body.innerHTML = "";
  host.instances.clear();
  host.mounts.length = 0;
});

describe("<graft-app>", () => {
  test("mounts from its attributes and reports state as an attribute and an event", async () => {
    const el = document.createElement("graft-app-test");
    el.setAttribute("app-id", "com.acme.report");
    el.setAttribute("route", "/orders");
    el.setAttribute("params", '{"id":"7"}');
    const states: string[] = [];
    el.addEventListener("graft-state", (e) => states.push((e as CustomEvent).detail.state));
    document.body.append(el);
    expect(host.mounts[0]).toMatchObject({ appId: "com.acme.report", opts: { route: "/orders", params: { id: "7" } } });
    only().setState("ready");
    expect(el.getAttribute("state")).toBe("ready");
    expect(states).toEqual(["ready"]);
    expect((el as unknown as { instance: FakeInstance }).instance).toBe(only());
  });

  test("auto-height, with auto-height-min and auto-height-max", () => {
    const el = document.createElement("graft-app-test");
    el.setAttribute("app-id", "a");
    el.setAttribute("auto-height", "");
    el.setAttribute("auto-height-max", "640");
    document.body.append(el);
    expect(host.mounts[0]!.opts.autoHeight).toEqual({ max: 640 });
    const plain = document.createElement("graft-app-test");
    plain.setAttribute("app-id", "b");
    document.body.append(plain);
    expect(host.mounts[1]!.opts.autoHeight).toBeUndefined();
  });

  test("attribute changes navigate and update params", async () => {
    const el = document.createElement("graft-app-test");
    el.setAttribute("app-id", "a");
    document.body.append(el);
    el.setAttribute("route", "/x");
    el.setAttribute("params", '{"q":1}');
    expect(only().calls).toEqual(["navigate:/x", 'setParams:{"q":1}']);
  });

  test("title, frame-class and frame-style go to the frame; changes update it", async () => {
    const el = document.createElement("graft-app-test");
    el.setAttribute("app-id", "a");
    el.setAttribute("frame-class", "rounded");
    el.setAttribute("frame-style", "opacity: 0.5; color-scheme: dark");
    document.body.append(el);
    expect(host.mounts[0]!.opts.frame).toEqual({ title: "a", className: "rounded", style: { opacity: "0.5", "color-scheme": "dark" } });
    el.setAttribute("title", "Report");
    el.removeAttribute("frame-style");
    expect(only().calls).toEqual(['frame:{"title":"Report","className":"rounded","style":{"opacity":"0.5","color-scheme":"dark"}}', 'frame:{"title":"Report","className":"rounded"}']);
  });

  test("moving keeps the instance; removing ends it (keep-alive: hibernates)", async () => {
    const el = document.createElement("graft-app-test");
    el.setAttribute("app-id", "a");
    document.body.append(el);
    const other = document.createElement("div");
    document.body.append(other);
    other.append(el);
    await tick();
    expect(only().calls).not.toContain("terminate");
    el.remove();
    await tick();
    expect(only().calls).toContain("terminate");

    const kept = document.createElement("graft-app-test");
    kept.setAttribute("app-id", "b");
    kept.setAttribute("keep-alive", "");
    document.body.append(kept);
    kept.remove();
    await tick();
    expect(only().calls).toEqual(["hibernate"]);
  });
});

describe("<graft-app> binding", () => {
  test("bind-* attributes become bind options; changes bind again; removal releases", async () => {
    const el = document.createElement("graft-app-test") as HTMLElement & { adapter?: unknown };
    el.setAttribute("app-id", "com.acme.products");
    el.setAttribute("bind-path", "/products");
    el.setAttribute("bind-host-params", "lang, utm_*");
    el.setAttribute("bind-param-prefix", "p.");
    el.setAttribute("bind-search", "app");
    el.setAttribute("bind-allow-leave", "");
    el.setAttribute("bind-host-navigation", "reload");
    el.setAttribute("route", "/ignored");
    document.body.append(el);
    expect(host.mounts[0]!.opts.bind).toEqual({ path: "/products", hostNavigation: "reload", search: "app", paramPrefix: "p.", hostParams: ["lang", "utm_*"], allowLeave: true });
    expect(host.mounts[0]!.opts.route).toBeUndefined();
    const adapter = { current: () => ({ pathname: "/", search: "", hash: "" }), navigate() {}, listen: () => () => {} };
    el.adapter = adapter;
    await tick();
    expect(host.binds.at(-1)!.opts.adapter).toBe(adapter);
    el.removeAttribute("bind-path");
    el.setAttribute("bind-param", "panel");
    await tick();
    expect(host.binds.at(-1)!.opts).toMatchObject({ param: "panel", adapter });
    expect(host.binds.at(-1)!.opts.hostParams).toBeUndefined();
    el.removeAttribute("bind-param");
    await tick();
    expect(only().binding).toBeNull();
    // Bound, then removed while the bind is still loading: released after it.
    el.setAttribute("bind-param", "panel");
    el.remove();
    await tick();
    expect(only().calls.slice(-2)).toEqual(["release:param:panel", "terminate"]);
    host.binds.length = 0;
  });

  test("history=isolated goes to mount; a mount that throws is a graft-error", async () => {
    const el = document.createElement("graft-app-test");
    el.setAttribute("app-id", "a");
    el.setAttribute("history", "isolated");
    document.body.append(el);
    expect(host.mounts[0]!.opts.history).toBe("isolated");
    el.remove();
    const mount = host.mount;
    host.mount = () => {
      throw new Error("E_EXISTS: taken");
    };
    const bad = document.createElement("graft-app-test");
    bad.setAttribute("app-id", "b");
    bad.setAttribute("bind-path", "/x");
    const errors: string[] = [];
    bad.addEventListener("graft-error", (e) => errors.push((e as CustomEvent).detail.message));
    document.body.append(bad);
    host.mount = mount;
    expect(errors).toEqual(["E_EXISTS: taken"]);
  });
});

