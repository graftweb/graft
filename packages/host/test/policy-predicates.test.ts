// policy.canCall and policy.canSubscribe: what they may answer, and that anything else refuses.
import { afterEach, describe, expect, test, vi } from "vitest";
import { assembleHost } from "../src/create.js";
import type { GraftHost } from "../src/host.js";
import { FakeWindow, fakeDom, silent, until } from "./facade-harness.js";
import { harness, sleep, type Harness } from "./rpc-harness.js";

let h: Harness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

function logger() {
  return { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

describe("canCall", () => {
  test("a promise holds the call until it settles", async () => {
    let decide!: (v: boolean) => void;
    const canCall = vi.fn(() => new Promise<boolean>((r) => (decide = r)));
    h = harness({ policy: { canCall } });
    let ran = 0;
    h.router.expose("erp.secret", () => ++ran);
    const a = await h.instance("com.acme.crm", "a1").open();
    const p = a.call("host", "erp.secret");
    await until(() => canCall.mock.calls.length === 1);
    await sleep(10);
    expect(ran).toBe(0);
    decide(true);
    await expect(p).resolves.toBe(1);
  });

  test("Promise<false> refuses, as false does, for host and app methods", async () => {
    h = harness({ policy: { defaultMethodAccess: "open", canCall: async () => false } });
    h.router.expose("erp.secret", () => "leaked");
    const b = await h.instance("com.acme.crm", "b1").open();
    b.expose("crm.secret", () => "leaked");
    const a = await h.instance("com.acme.report", "a1").open();
    await sleep(5);
    await expect(a.call("host", "erp.secret")).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
    await expect(a.call("com.acme.crm", "crm.secret")).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
  });

  test("an answer that is not a boolean refuses and is logged", async () => {
    const log = logger();
    let answer: unknown = undefined;
    h = harness({ logger: log, policy: { canCall: (() => answer) as never } });
    h.router.expose("erp.secret", () => "leaked");
    const a = await h.instance("com.acme.crm", "a1").open();
    for (answer of [undefined, null, 1, "yes", {}, Promise.resolve("yes")]) {
      await expect(a.call("host", "erp.secret")).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
    }
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0]![0]).toMatch(/policy\.canCall returned undefined instead of a boolean/);
  });

  test("the decision counts against the call's deadline", async () => {
    h = harness({ policy: { canCall: () => new Promise<boolean>(() => {}) } });
    h.router.expose("erp.secret", () => "leaked");
    const a = await h.instance("com.acme.crm", "a1").open();
    await expect(a.with({ timeoutMs: 50 }).call("host", "erp.secret")).rejects.toMatchObject({ code: "E_TIMEOUT" });
  });

  test("a deadline that passed before the decision fails the call at once", async () => {
    let asked = 0;
    h = harness({
      policy: {
        canCall: () => {
          asked++;
          vi.setSystemTime(Date.now() + 60_000);
          return new Promise<boolean>(() => {});
        },
      },
    });
    h.router.expose("erp.secret", () => "leaked");
    const a = await h.instance("com.acme.crm", "a1").open();
    // No timer runs: the call must fail without one.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await expect(a.with({ timeoutMs: 1000 }).call("host", "erp.secret")).rejects.toMatchObject({ code: "E_TIMEOUT" });
      expect(asked).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("without a deadline, a pending decision waits for the call's cancellation", async () => {
    h = harness({ policy: { canCall: () => new Promise<boolean>(() => {}) } });
    h.router.expose("erp.secret", () => "leaked");
    const a = await h.instance("com.acme.crm", "a1").open();
    const ac = new AbortController();
    const p = a.with({ timeoutMs: 0, signal: ac.signal }).call("host", "erp.secret");
    await sleep(20);
    ac.abort();
    await expect(p).rejects.toMatchObject({ code: "E_ABORTED" });
  });

  test("the time the decision took is taken off the method's deadline", async () => {
    let deadline = 0;
    h = harness({ policy: { canCall: () => sleep(100).then(() => true) } });
    h.router.expose("erp.slow", (ctx) => {
      deadline = ctx.deadline - performance.now();
      return 1;
    });
    const a = await h.instance("com.acme.crm", "a1").open();
    await expect(a.with({ timeoutMs: 1000 }).call("host", "erp.slow")).resolves.toBe(1);
    expect(deadline).toBeGreaterThan(0);
    expect(deadline).toBeLessThan(950);
  });

  test("a rejected decision fails the call", async () => {
    h = harness({ policy: { canCall: async () => { throw new Error("policy server down"); } } });
    h.router.expose("erp.secret", () => "leaked");
    const a = await h.instance("com.acme.crm", "a1").open();
    await expect(a.call("host", "erp.secret")).rejects.toMatchObject({ message: expect.stringContaining("policy server down") });
  });

  test("describe leaves out what a promise would decide", async () => {
    h = harness({ policy: { canCall: (_c, _t, m) => (m === "erp.sync" ? true : Promise.resolve(true)) } });
    h.router.expose("erp.sync", () => 1);
    h.router.expose("erp.async", () => 1);
    const d = h.router.describe({ kind: "app", appId: "com.acme.crm", instanceId: "" });
    expect(d.host.methods.map((m) => m.name)).toEqual(["erp.sync"]);
  });
});

describe("canSubscribe", () => {
  test("a promise refuses (it must answer synchronously) and is logged", async () => {
    const log = logger();
    h = harness({ logger: log, policy: { canSubscribe: (async () => true) as never } });
    h.router.defineEvent("erp.changed", {});
    const a = await h.instance("com.acme.crm", "a1").open();
    await expect(a.on("erp.changed", () => {}, { from: "host" }).subscribed).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
    expect(log.error.mock.calls[0]![0]).toMatch(/policy\.canSubscribe returned a promise/);
  });

  test("an answer that is not a boolean refuses", async () => {
    h = harness({ logger: logger(), policy: { canSubscribe: (() => undefined) as never } });
    h.router.defineEvent("erp.changed", {});
    const a = await h.instance("com.acme.crm", "a1").open();
    await expect(a.on("erp.changed", () => {}, { from: "host" }).subscribed).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
  });
});

describe("through createHost", () => {
  const enc = new TextEncoder();
  let hosts: GraftHost[] = [];
  afterEach(async () => {
    for (const x of hosts) await x.dispose();
    hosts = [];
  });

  async function connected(policy: Record<string, unknown>) {
    const win = new FakeWindow();
    const dom = fakeDom(win);
    const host = await assembleHost({ runtime: { origin: "https://{app}.run.example" }, storage: "memory", logger: silent, policy } as never, { window: win, dom, heartbeatMs: 0 });
    hosts.push(host);
    const id = "com.acme.crm";
    await host.apps.install({ files: { "graft.json": enc.encode(JSON.stringify({ graft: 1, id, name: id, version: "0.1.0", entry: "/index.html" })), "index.html": enc.encode("<!doctype html>") } });
    const inst = host.mount(id, "box");
    await until(() => dom.frames.length > 0);
    const app = await dom.frames[0]!.open();
    app.ready();
    await inst.ready;
    return { host, app };
  }

  test("an async canCall that answers false refuses", async () => {
    const { host, app } = await connected({ canCall: async () => false });
    host.expose("erp.secret", () => "leaked");
    await expect(app.call("host", "erp.secret")).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
  });

  test("an async canCall that answers true allows", async () => {
    const { host, app } = await connected({ canCall: async () => true });
    host.expose("erp.open", () => "ok");
    await expect(app.call("host", "erp.open")).resolves.toBe("ok");
  });
});
