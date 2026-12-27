// @vitest-environment happy-dom
import { afterEach, describe, expect, test } from "vitest";
import type { GraftHost, TraceEntry } from "@graftweb/host";
import { mountDevtools, type Devtools } from "../src/index.js";

type Listener = (...a: any[]) => void;

function fakeHost() {
  const errorListeners = new Set<Listener>();
  const lifecycle = new Set<Listener>();
  let tap: ((e: TraceEntry) => void) | undefined;
  const inst = {
    id: "i1",
    appId: "com.acme.report",
    live: true,
    calls: [] as string[],
    on(type: string, fn: Listener) {
      if (type === "error") errorListeners.add(fn);
      return () => errorListeners.delete(fn);
    },
    hibernate() {
      inst.calls.push("hibernate");
    },
    resume() {},
    reload() {},
    terminate() {},
  };
  const host = {
    instances: new Map([["i1", inst]]),
    diagnostics: () => ({
      instances: [{ id: "i1", appId: "com.acme.report", version: "1.0.0", state: "ready", keepAlive: false, lastActive: 0, timings: { appConnected: 12, appReady: 30 }, pendingCalls: 1 }],
      router: {
        pendingCalls: 1,
        oldestPendingMs: 250,
        messagesPerSecond: 4,
        channelList: [{ instanceId: "i1", appId: "com.acme.report", docSeq: 2, role: "app", aux: false, inflight: 1, outgoing: 0, methods: 3, subscriptions: 2, unresponsive: false }],
        perInstance: { i1: { pendingCalls: 1, oldestPendingMs: 250 } },
      },
      policy: { maxLiveInstances: 8 },
    }),
    inspect: () => ({
      host: { methods: [{ name: "erp.getOrder", allow: "*" }], subscriptions: [], events: [] },
      instances: [{ instanceId: "i1", appId: "com.acme.report", docSeq: 2, methods: [{ name: "report.render" }], subscriptions: [{ pattern: "erp.orderChanged", from: "host" }], events: [], interest: ["report.generated"] }],
    }),
    trace(fn: (e: TraceEntry) => void) {
      tap = fn;
      return () => (tap = undefined);
    },
    onLifecycle(_t: string, fn: Listener) {
      lifecycle.add(fn);
      return () => lifecycle.delete(fn);
    },
    storage: {
      domains: async () => [{ id: "app:com.acme.report", created: 0, usage: 2048, quota: 100 * 1024 * 1024, acl: null }],
      estimate: async () => ({ usage: 4096, quota: 1 << 30, persisted: true }),
      info: () => ({ kind: "memory", caps: {} }),
      leases: async () => [{ id: "l1", from: "com.acme.report", to: "com.acme.viewer", domain: "app:com.acme.report", path: "/a.txt", kind: "file", access: "r", expiresAt: null }],
      sessions: async () => [{ instanceId: "i1", appId: "com.acme.report", grants: { "app:com.acme.report": "rw" }, leases: [] }],
    },
    describeForAI: () => "# Capabilities of the test host",
  };
  return {
    host: host as unknown as GraftHost,
    inst,
    fireError: (e: unknown) => errorListeners.forEach((fn) => fn(e)),
    trace: (e: TraceEntry) => tap?.(e),
    tapped: () => tap !== undefined,
    errorListeners,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 10));
let tools: Devtools | undefined;
afterEach(() => {
  tools?.dispose();
  tools = undefined;
  document.body.innerHTML = "";
});
const ui = () => document.querySelector("[data-graft-devtools]")!.shadowRoot!;
const text = () => ui().querySelector("main")!.textContent ?? "";
const click = (selector: string) => (ui().querySelector(selector) as HTMLElement).click();

describe("devtools", () => {
  test("instances, calls, subscriptions, storage and capabilities", async () => {
    const f = fakeHost();
    tools = mountDevtools(f.host, { open: true, refreshMs: 60_000 });
    await flush();
    expect(text()).toContain("com.acme.report");
    expect(text()).toContain("ready");
    expect(text()).toContain("12 ms / 30 ms");
    click('[data-tab="calls"]');
    await flush();
    expect(text()).toContain("1 requests in flight · oldest 250 ms");
    click('[data-tab="subscriptions"]');
    await flush();
    expect(text()).toContain("erp.getOrder");
    expect(text()).toContain("erp.orderChanged");
    expect(text()).toContain("report.generated");
    click('[data-tab="storage"]');
    await flush();
    expect(text()).toContain("app:com.acme.report");
    expect(text()).toContain("2.0 KB");
    expect(text()).toContain("com.acme.viewer");
    expect(text()).toContain("app:com.acme.report rw");
    click('[data-tab="capabilities"]');
    await flush();
    expect(text()).toContain("# Capabilities of the test host");
  });

  test("instance actions call the instance", async () => {
    const f = fakeHost();
    tools = mountDevtools(f.host, { open: true, refreshMs: 60_000 });
    await flush();
    const hibernate = [...ui().querySelectorAll("main button")].find((b) => b.textContent === "Hibernate") as HTMLElement;
    hibernate.click();
    await flush();
    expect(f.inst.calls).toEqual(["hibernate"]);
  });

  test("errors of every instance are collected", async () => {
    const f = fakeHost();
    tools = mountDevtools(f.host, { open: true, refreshMs: 60_000 });
    f.fireError({ kind: "error", message: "TypeError: boom", stack: "at x.js:1", time: 0 });
    tools.show("errors");
    await flush();
    expect(text()).toContain("TypeError: boom");
    expect(text()).toContain("at x.js:1");
  });

  test("the message log records, filters and pauses", async () => {
    const f = fakeHost();
    tools = mountDevtools(f.host, { open: true, refreshMs: 60_000 });
    f.trace({ at: 0, dir: "in", instanceId: "i1", t: "call", id: 7, name: "erp.getOrder" });
    f.trace({ at: 1, dir: "out", instanceId: "i1", t: "err", id: 7, code: "E_TIMEOUT" });
    tools.show("messages");
    await flush();
    expect(text()).toContain("erp.getOrder");
    expect(text()).toContain("E_TIMEOUT");
    click(".toolbar button");
    await flush();
    f.trace({ at: 2, dir: "in", instanceId: "i1", t: "call", name: "paused.call" });
    tools.show("messages");
    await flush();
    expect(text()).not.toContain("paused.call");
  });

  test("the hotkey toggles a floating panel; dispose cleans up", async () => {
    const f = fakeHost();
    tools = mountDevtools(f.host);
    expect(tools.isOpen).toBe(false);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "G", ctrlKey: true, shiftKey: true }));
    expect(tools.isOpen).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "g", ctrlKey: true, shiftKey: true }));
    expect(tools.isOpen).toBe(false);
    tools.dispose();
    expect(document.querySelector("[data-graft-devtools]")).toBeNull();
    expect(f.tapped()).toBe(false);
    expect(f.errorListeners.size).toBe(0);
  });

  test("without router inspection or tracing the tabs say so", async () => {
    const f = fakeHost();
    const h = f.host as unknown as { inspect: () => undefined; trace: () => undefined };
    h.inspect = () => undefined;
    h.trace = () => undefined;
    tools = mountDevtools(f.host, { open: true, refreshMs: 60_000 });
    tools.show("subscriptions");
    await flush();
    expect(text()).toContain("does not describe its tables");
    tools.show("messages");
    await flush();
    expect(text()).toContain("does not report its messages");
  });
});

describe("devtools bindings", () => {
  test("lists bindings and their history messages, newest first, with drop reasons", async () => {
    const f = fakeHost();
    const h = f.host as unknown as { diagnostics: () => Record<string, unknown> };
    const base = h.diagnostics;
    h.diagnostics = () => ({
      ...base(),
      bindings: [
        {
          key: "path:/products",
          mode: "path",
          appId: "com.acme.report",
          instanceId: "i1",
          route: "/42?tab=a",
          hostUrl: "/products/42?tab=a",
          entries: { back: 2, forward: 1 },
          shim: "active",
          seq: 3,
          counts: { "stale-ack": 1 },
          messages: [
            { at: 1000, dir: "in", t: "push", route: "/42?tab=a", ack: 2 },
            { at: 2000, dir: "in", t: "replace", route: "/41", ack: 1, diag: "stale-ack" },
            { at: 3000, dir: "out", t: "pop", route: "/40", seq: 3 },
          ],
        },
        { key: "param:chat", mode: "param", appId: "com.acme.chat", instanceId: "i2", route: "/", hostUrl: "/products/42?tab=a", shim: "mirror", seq: 0, entries: { back: 0, forward: 0 }, counts: {}, messages: [] },
      ],
    });
    tools = mountDevtools(f.host, { open: true, refreshMs: 60_000 });
    tools.show("bindings");
    await flush();
    const t = text();
    expect(t).toContain("path:/products");
    expect(t).toContain("/products/42?tab=a");
    expect(t).toContain("param:chat");
    expect(t).toContain("mirror");
    expect(t).toContain("stale-ack");
    expect(t).toContain("2 / 1");
    const rows = [...ui().querySelectorAll("[data-refresh] tbody tr")].map((r) => r.children[3]!.textContent);
    expect(rows).toEqual(["pop", "replace", "push"]);
  });

  test("a host without binding diagnostics says so", async () => {
    const f = fakeHost();
    tools = mountDevtools(f.host, { open: true, refreshMs: 60_000 });
    tools.show("bindings");
    await flush();
    expect(text()).toContain("does not report route bindings");
  });
});

