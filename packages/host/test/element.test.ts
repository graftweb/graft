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

  test("attribute changes navigate and update params", async () => {
    const el = document.createElement("graft-app-test");
    el.setAttribute("app-id", "a");
    document.body.append(el);
    el.setAttribute("route", "/x");
    el.setAttribute("params", '{"q":1}');
    expect(only().calls).toEqual(["navigate:/x", 'setParams:{"q":1}']);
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
