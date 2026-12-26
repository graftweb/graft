import { afterEach, describe, expect, test, vi } from "vitest";
import { GraftError, transfer, type Source } from "@graftweb/protocol";
import { harness, sleep, type Harness } from "./rpc-harness.js";

let h: Harness;
afterEach(() => h?.close());

describe("handshake", () => {
  test("a document connects and gets its identity and context", async () => {
    h = harness();
    const events: string[] = [];
    h.router.onChannel("*", (e) => events.push(e.type));
    const a = h.instance("com.acme.crm", "i1", { context: { route: "/x" } });
    const ep = await a.open();
    expect(ep.identity).toEqual({ appId: "com.acme.crm", instanceId: "i1" });
    ep.ready();
    await sleep(5);
    expect(events).toEqual(["connected", "ready"]);
  });

  test("hello from an unknown window or a wrong origin is ignored", async () => {
    h = harness();
    const a = h.instance("com.acme.crm", "i1", { attach: false });
    await expect(a.open({ expectedHostOrigins: ["https://erp.example"], timeoutMs: 100 }).then(() => "connected", (e) => e.code)).resolves.toBe("E_TARGET_UNAVAILABLE");
  }, 5000);

  test("the document refuses a welcome from an origin it does not expect", async () => {
    h = harness();
    const a = h.instance("com.acme.crm", "i1");
    await expect(a.open({ expectedHostOrigins: ["https://other.example"], timeoutMs: 100 })).rejects.toMatchObject({ code: "E_TARGET_UNAVAILABLE" });
  }, 5000);
});

describe("methods", () => {
  test("app calls host and host calls app, with the caller written by the host", async () => {
    h = harness();
    let seen: Source | undefined;
    let version: string | undefined;
    h.router.expose("erp.getOrder", (id: string, ctx) => {
      seen = ctx.caller;
      version = ctx.callerVersion;
      return { id };
    });
    const a = h.instance("com.acme.crm", "i1", { version: "1.2.0" });
    const ep = await a.open();
    await expect(ep.call("host", "erp.getOrder", "42")).resolves.toEqual({ id: "42" });
    expect(seen).toEqual({ kind: "app", appId: "com.acme.crm", instanceId: "i1" });
    expect(version).toBe("1.2.0");

    ep.expose("crm.ping", (x: number, ctx) => ({ x, caller: ctx.caller }));
    await expect(h.router.call("com.acme.crm", "crm.ping", [1])).resolves.toEqual({ x: 1, caller: { kind: "host" } });
  });

  test("unknown host methods and reserved names", async () => {
    h = harness();
    const ep = await h.instance("com.acme.crm", "i1").open();
    await expect(ep.call("host", "erp.nope")).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
    expect(() => ep.expose("graft.fs.connect", () => 1)).toThrow(expect.objectContaining({ code: "E_RESERVED" }));
    ep.expose("crm.a", () => 1);
    expect(() => ep.expose("crm.a", () => 1)).toThrow(expect.objectContaining({ code: "E_EXISTS" }));
  });

  test("app to app: secure default, allow lists, allow '*', same app", async () => {
    h = harness();
    const b = await h.instance("com.acme.crm", "b1").open();
    const b2 = await h.instance("com.acme.crm", "b2").open();
    const a = await h.instance("com.acme.report", "a1").open();
    const o = await h.instance("org.other", "o1").open();
    b.expose("crm.private", () => "private");
    b.expose("crm.listed", () => "listed", { allow: ["com.acme.*"] });
    b.expose("crm.public", () => "public", { allow: "*" });
    await sleep(5);
    await expect(a.call("com.acme.crm", "crm.private")).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
    await expect(b2.call("com.acme.crm", "crm.private")).resolves.toBe("private");
    await expect(a.call("com.acme.crm", "crm.listed")).resolves.toBe("listed");
    await expect(o.call("com.acme.crm", "crm.listed")).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
    await expect(o.call("com.acme.crm", "crm.public")).resolves.toBe("public");
    await expect(h.router.call("com.acme.crm", "crm.private")).resolves.toBe("private");
  });

  test("debug mode says access denied, with a hint", async () => {
    h = harness({ debug: true });
    const b = await h.instance("com.acme.crm", "b1").open();
    const a = await h.instance("com.acme.report", "a1").open();
    b.expose("crm.private", () => 1);
    await sleep(5);
    const e = (await a.call("com.acme.crm", "crm.private").catch((x) => x)) as GraftError;
    expect(e).toBeInstanceOf(GraftError);
    expect(e.code).toBe("E_ACCESS_DENIED");
    expect(e.hint).toContain("allow");
  });

  test("policy: open default and canCall", async () => {
    h = harness({ policy: { defaultMethodAccess: "open", canCall: (c, _t, m) => !(c.kind === "app" && m === "crm.blocked") } });
    const b = await h.instance("com.acme.crm", "b1").open();
    const a = await h.instance("com.acme.report", "a1").open();
    b.expose("crm.any", () => 1);
    b.expose("crm.blocked", () => 1, { allow: "*" });
    await sleep(5);
    await expect(a.call("com.acme.crm", "crm.any")).resolves.toBe(1);
    await expect(a.call("com.acme.crm", "crm.blocked")).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
  });

  test("a call waits for the provider to register", async () => {
    h = harness();
    const b = await h.instance("com.acme.crm", "b1").open();
    const a = await h.instance("com.acme.report", "a1").open();
    const p = a.with({ waitForProviderMs: 1000 }).call("com.acme.crm", "crm.late", 2);
    await sleep(20);
    b.expose("crm.late", (x: number) => x * 2, { allow: "*" });
    await expect(p).resolves.toBe(4);
    await expect(a.with({ waitForProviderMs: 30 }).call("com.acme.crm", "crm.never")).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
  });

  test("on-demand start, unavailable, hibernated", async () => {
    let started = false;
    h = harness({
      policy: {
        onDemand: async (appId) => {
          if (appId === "com.acme.sleepy") throw new GraftError("E_HIBERNATED", "asleep");
          if (appId !== "com.acme.crm") return false;
          started = true;
          setTimeout(async () => {
            const b = await h.instance("com.acme.crm", "b1").open();
            b.expose("crm.hello", () => "hi", { allow: "*" });
          }, 10);
          return true;
        },
      },
    });
    const a = await h.instance("com.acme.report", "a1").open();
    await expect(a.call("com.acme.crm", "crm.hello")).resolves.toBe("hi");
    expect(started).toBe(true);
    await expect(a.call("com.acme.none", "x.y")).rejects.toMatchObject({ code: "E_TARGET_UNAVAILABLE" });
    await expect(a.call("com.acme.sleepy", "x.y")).rejects.toMatchObject({ code: "E_HIBERNATED" });
  });

  test("timeouts and cancellation reach the callee", async () => {
    h = harness();
    const b = await h.instance("com.acme.crm", "b1").open();
    const a = await h.instance("com.acme.report", "a1").open();
    const aborted: string[] = [];
    b.expose(
      "crm.slow",
      (tag: string, ctx) =>
        new Promise((_, reject) => {
          ctx.signal.addEventListener("abort", () => {
            aborted.push(tag);
            reject(ctx.signal.reason);
          });
        }),
      { allow: "*" },
    );
    await sleep(5);
    await expect(a.with({ timeoutMs: 40 }).call("com.acme.crm", "crm.slow", "t")).rejects.toMatchObject({ code: "E_TIMEOUT" });
    const ctl = new AbortController();
    const p = a.with({ signal: ctl.signal }).call("com.acme.crm", "crm.slow", "c");
    await sleep(10);
    ctl.abort();
    await expect(p).rejects.toMatchObject({ code: "E_ABORTED" });
    await sleep(20);
    expect(aborted.sort()).toEqual(["c", "t"]);
  });

  test("errors keep their code; plain errors become E_REMOTE", async () => {
    h = harness();
    const b = await h.instance("com.acme.crm", "b1").open();
    const a = await h.instance("com.acme.report", "a1").open();
    b.expose("crm.type", () => { throw new TypeError("bad input"); }, { allow: "*" });
    b.expose("crm.graft", () => { throw new GraftError("E_STORAGE_NOT_FOUND", "gone", { detail: { path: "/x" } }); }, { allow: "*" });
    await sleep(5);
    const e1 = await a.call("com.acme.crm", "crm.type").catch((x) => x);
    expect(e1).toMatchObject({ code: "E_REMOTE", remoteName: "TypeError", message: "bad input" });
    const e2 = await a.call("com.acme.crm", "crm.graft").catch((x) => x);
    expect(e2).toMatchObject({ code: "E_STORAGE_NOT_FOUND", detail: { path: "/x" } });
    await expect(a.call("com.acme.crm", "crm.type", () => 1)).rejects.toMatchObject({ code: "E_SERIALIZE" });
  });

  test("buffers are transferred, not copied, across two hops", async () => {
    h = harness();
    const b = await h.instance("com.acme.crm", "b1").open();
    const a = await h.instance("com.acme.report", "a1").open();
    b.expose("crm.sum", (buf: ArrayBuffer) => { const u = new Uint8Array(buf); return transfer({ sum: u.reduce((s, x) => s + x, 0), back: buf }); }, { allow: "*" });
    await sleep(5);
    const buf = new Uint8Array([1, 2, 3]).buffer;
    const r = (await a.call("com.acme.crm", "crm.sum", transfer(buf))) as { sum: number; back: ArrayBuffer };
    expect(buf.byteLength).toBe(0);
    expect(r.sum).toBe(6);
    expect(new Uint8Array(r.back)).toEqual(new Uint8Array([1, 2, 3]));
  });

  test("ports in results and arguments are transferred without being listed", async () => {
    h = harness();
    h.router.expose("files.connect", () => {
      const { port1, port2 } = new MessageChannel();
      port1.addEventListener("message", (e) => port1.postMessage({ echo: e.data }));
      port1.start();
      return { port: port2, info: "data plane" };
    });
    const app = await h.instance("com.acme.crm", "b1").open();
    const r = (await app.call("host", "files.connect")) as { port: MessagePort; info: string };
    expect(r.info).toBe("data plane");
    const echoed = new Promise((resolve) => r.port.addEventListener("message", (e) => resolve(e.data)));
    r.port.start();
    r.port.postMessage(1);
    await expect(echoed).resolves.toEqual({ echo: 1 });
    r.port.close();

    let got: unknown;
    h.router.expose("files.take", (x: { port: MessagePort }) => { got = x.port; x.port.close(); return true; });
    const { port1 } = new MessageChannel();
    await expect(app.call("host", "files.take", { port: port1 })).resolves.toBe(true);
    expect(got).toBeInstanceOf(MessagePort);
  });

  test("instances: primary by default, round robin with 'any', explicit instance", async () => {
    h = harness();
    const b1 = await h.instance("com.acme.crm", "b1").open();
    const b2 = await h.instance("com.acme.crm", "b2").open();
    b1.expose("crm.who", () => "b1", { allow: "*" });
    b2.expose("crm.who", () => "b2", { allow: "*" });
    b1.expose("crm.rr", () => "b1", { allow: "*", instances: "any" });
    b2.expose("crm.rr", () => "b2", { allow: "*", instances: "any" });
    await sleep(5);
    expect(await h.router.call("com.acme.crm", "crm.who")).toBe("b1");
    expect(await h.router.call({ app: "com.acme.crm", instance: "b2" }, "crm.who")).toBe("b2");
    const rr = [await h.router.call("com.acme.crm", "crm.rr"), await h.router.call("com.acme.crm", "crm.rr")];
    expect(rr.sort()).toEqual(["b1", "b2"]);
  });

  test("contracts and remote proxies", async () => {
    const { defineContract, method } = await import("@graftweb/protocol");
    const Erp = defineContract("erp", { methods: { getOrder: method<(id: string) => { id: string }>() } });
    h = harness();
    h.router.expose(Erp, { getOrder: (id: string) => ({ id }) });
    const ep = await h.instance("com.acme.crm", "i1").open();
    const erp = ep.remote("host", Erp);
    await expect(erp.getOrder("1")).resolves.toEqual({ id: "1" });
    await expect(erp.getOrder.with({ timeoutMs: 1000 })("2")).resolves.toEqual({ id: "2" });
    const dyn = ep.remote("host") as any;
    await expect(dyn.erp.getOrder("3")).resolves.toEqual({ id: "3" });
  });
});

describe("events", () => {
  test("fire-and-forget reaches subscribers; nothing is sent without interest", async () => {
    const log: string[] = [];
    h = harness({ debug: true, logger: { debug: (m) => log.push(m) } });
    const a = await h.instance("com.acme.erp", "a1").open();
    const b = await h.instance("com.acme.crm", "b1").open();
    a.emit("orders.created", { id: 1 });
    await sleep(10);
    expect(log.some((m) => m.includes("emit"))).toBe(false);
    const got: unknown[] = [];
    const sub = b.on("orders.*", (p, ev) => { got.push([p, ev.source]); }, { from: "com.acme.erp" });
    await sub.subscribed;
    a.emit("orders.created", { id: 2 });
    await sleep(10);
    expect(got).toEqual([[{ id: 2 }, { kind: "app", appId: "com.acme.erp", instanceId: "a1" }]]);
    sub();
    await sleep(10);
    log.length = 0;
    a.emit("orders.created", { id: 3 });
    await sleep(10);
    expect(log.some((m) => m.includes("emit"))).toBe(false);
    expect(got).toHaveLength(1);
  });

  test("a burst of host events reaches a document in a few batched messages", async () => {
    h = harness();
    const b = await h.instance("com.acme.crm", "b1").open();
    let got = 0;
    await b.on("demo.tick", () => { got++; }, { from: "host" }).subscribed;
    let messages = 0;
    (b as unknown as { link: { port: MessagePort } }).link.port.addEventListener("message", () => messages++);
    for (let i = 0; i < 1000; i++) h.router.emit("demo.tick", { i });
    await sleep(30);
    expect(got).toBe(1000);
    expect(messages).toBeLessThanOrEqual(8);
  });

  test("an event that cannot be cloned is dropped and reported, the others arrive", async () => {
    const warnings: string[] = [];
    h = harness({ logger: { warn: (m) => warnings.push(m) } });
    const b = await h.instance("com.acme.crm", "b1").open();
    const got: unknown[] = [];
    await b.on("demo.*", (p) => { got.push(p); }, { from: "host" }).subscribed;
    h.router.emit("demo.a", 1);
    h.router.emit("demo.b", () => 2);
    h.router.emit("demo.c", 3);
    await sleep(20);
    expect(got).toEqual([1, 3]);
    expect(warnings.some((w) => w.includes("could not be sent"))).toBe(true);
  });

  test("the emitter's own handlers run locally and are not echoed back", async () => {
    h = harness();
    const a = await h.instance("com.acme.erp", "a1").open();
    const b = await h.instance("com.acme.crm", "b1").open();
    const own = vi.fn();
    a.on("orders.created", own);
    await b.on("orders.created", () => {}, { from: "com.acme.erp" }).subscribed;
    a.emit("orders.created", 1);
    await sleep(10);
    expect(own).toHaveBeenCalledTimes(1);
  });

  test("awaited events chain by priority across documents, the host included, and can be cancelled", async () => {
    h = harness();
    const a = await h.instance("com.acme.erp", "a1").open();
    const b = await h.instance("com.acme.crm", "b1").open();
    const c = await h.instance("com.acme.stock", "c1").open();
    a.declareEvent("orders.before-save", { allow: "*", await: true, cancelable: true });
    const order: string[] = [];
    await b.on("orders.before-save", (p: { n: number[] }) => { order.push("b10"); return { n: [...p.n, 10] }; }, { from: "com.acme.erp", priority: 10 }).subscribed;
    await c.on("orders.before-save", (p: { n: number[] }) => { order.push("c5"); return { n: [...p.n, 5] }; }, { from: "com.acme.erp", priority: 5 }).subscribed;
    await b.on("orders.before-save", (p: { n: number[] }) => { order.push("b0"); p.n.push(0); }, { from: "com.acme.erp", priority: 0 }).subscribed;
    await h.router.on("orders.before-save", (p: { n: number[] }) => { order.push("h7"); return { n: [...p.n, 7] }; }, { from: "com.acme.erp", priority: 7 }).subscribed;
    a.on("orders.before-save", (p: { n: number[] }) => { order.push("a3"); return { n: [...p.n, 3] }; }, { priority: 3 });
    await sleep(10);
    const r = await a.emit("orders.before-save", { n: [] }, { await: true, cancelable: true });
    expect(order).toEqual(["b10", "h7", "c5", "a3", "b0"]);
    expect(r).toEqual({ cancelled: false, payload: { n: [10, 7, 5, 3, 0] }, errors: [] });

    order.length = 0;
    await c.on("orders.before-save", (_p, ev) => { order.push("c6"); return ev.cancel("no stock"); }, { from: "com.acme.erp", priority: 6 }).subscribed;
    const r2 = await a.emit("orders.before-save", { n: [] }, { await: true, cancelable: true });
    expect(order).toEqual(["b10", "h7", "c6"]);
    expect(r2).toMatchObject({ cancelled: true, reason: "no stock", by: { kind: "app", appId: "com.acme.stock" }, payload: { n: [10, 7] } });
  });

  test("awaited event with only local subscribers sends nothing", async () => {
    const log: string[] = [];
    h = harness({ debug: true, logger: { debug: (m) => log.push(m) } });
    const a = await h.instance("com.acme.erp", "a1").open();
    a.on("orders.check", (p: number) => p + 1);
    a.on("orders.check", (p: number) => p * 10, { priority: 5 });
    const r = await a.emit("orders.check", 1, { await: true });
    expect(r).toEqual({ cancelled: false, payload: 11, errors: [] });
    expect(log.some((m) => m.includes("emit"))).toBe(false);
  });

  test("subscriber errors and timeouts: continue or abort", async () => {
    h = harness();
    const a = await h.instance("com.acme.erp", "a1").open();
    const b = await h.instance("com.acme.crm", "b1").open();
    a.declareEvent("orders.check", { allow: "*", await: true });
    await b.on("orders.check", () => { throw new Error("broken"); }, { from: "com.acme.erp", priority: 2 }).subscribed;
    await h.router.on("orders.check", (p: number) => p + 1, { from: "com.acme.erp", priority: 1 }).subscribed;
    const r = await a.emit("orders.check", 1, { await: true });
    expect(r.payload).toBe(2);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]!.error).toMatchObject({ code: "E_REMOTE", message: "broken" });
    await expect(a.emit("orders.check", 1, { await: true, onError: "abort" })).rejects.toMatchObject({ code: "E_REMOTE" });

    await b.on("orders.slow", () => new Promise(() => {}), { from: "com.acme.erp" }).subscribed;
    a.declareEvent("orders.slow", { allow: "*", await: true });
    await sleep(10);
    const r2 = await a.emit("orders.slow", 5, { await: true, subscriberTimeoutMs: 30 });
    expect(r2.payload).toBe(5);
    expect(r2.errors[0]!.error.code).toBe("E_TIMEOUT");
  });

  test("access: awaited app events are host-only unless allowed; declarations revoke", async () => {
    h = harness();
    const a = await h.instance("com.acme.erp", "a1").open();
    const b = await h.instance("com.acme.crm", "b1").open();
    const got = vi.fn();
    await b.on("orders.before", got, { from: "com.acme.erp" }).subscribed;
    await a.emit("orders.before", 1, { await: true });
    expect(got).not.toHaveBeenCalled();
    a.emit("orders.before", 2);
    await sleep(10);
    expect(got).toHaveBeenCalledTimes(1);

    const revoked = vi.fn();
    const sub = b.on("orders.secret", () => {}, { from: "com.acme.erp" });
    sub.onRevoked(revoked);
    await sub.subscribed;
    a.declareEvent("orders.secret", { allow: ["org.partner"] });
    await sleep(10);
    expect(revoked).toHaveBeenCalledWith(expect.objectContaining({ code: "E_ACCESS_DENIED" }));
    await expect(b.on("orders.secret", () => {}, { from: "com.acme.erp" }).subscribed).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
  });

  test("host events: targeted delivery and filters", async () => {
    h = harness();
    const b1 = await h.instance("com.acme.crm", "b1").open();
    const b2 = await h.instance("com.acme.crm", "b2").open();
    const got: string[] = [];
    await b1.on("graft.lifecycle.suspend", () => { got.push("b1"); return { snapshot: 1 }; }, { from: "host" }).subscribed;
    await b2.on("graft.lifecycle.suspend", () => { got.push("b2"); }, { from: "host" }).subscribed;
    const r = await h.router.emit("graft.lifecycle.suspend", {}, { await: true, to: "b1" });
    expect(got).toEqual(["b1"]);
    expect(r).toMatchObject({ payload: { snapshot: 1 } });

    h.router.defineEvent("graft.fs.change", { match: (filter, payload) => (payload as { path: string }).path.startsWith((filter as { prefix: string }).prefix) });
    const seen: string[] = [];
    await b1.on("graft.fs.change", (p: { path: string }) => { seen.push("b1:" + p.path); }, { from: "host", filter: { prefix: "/a/" } }).subscribed;
    await b2.on("graft.fs.change", (p: { path: string }) => { seen.push("b2:" + p.path); }, { from: "host", filter: { prefix: "/b/" } }).subscribed;
    h.router.emit("graft.fs.change", { path: "/a/x" });
    h.router.emit("graft.fs.change", { path: "/b/y" });
    await sleep(10);
    expect(seen.sort()).toEqual(["b1:/a/x", "b2:/b/y"]);
  });

  test("wildcard sources can be turned off", async () => {
    h = harness({ policy: { wildcardSource: false } });
    const b = await h.instance("com.acme.crm", "b1").open();
    await expect(b.on("orders.created", () => {}).subscribed).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
    await expect(b.on("orders.created", () => {}, { from: "com.acme.erp" }).subscribed).resolves.toBeUndefined();
  });
});

describe("documents and ports", () => {
  test("a new document replaces the old one; calls to the old one fail with E_DISCONNECTED", async () => {
    h = harness();
    const disconnected: string[] = [];
    h.router.onChannel("*", (e) => { if (e.type === "disconnected") disconnected.push(e.reason); });
    const inst = h.instance("com.acme.crm", "b1");
    const doc1 = await inst.open();
    doc1.expose("crm.hang", () => new Promise(() => {}));
    await sleep(5);
    const pending = h.router.call("com.acme.crm", "crm.hang").catch((e) => e);
    await sleep(5);
    const doc2 = await inst.open();
    await expect(pending).resolves.toMatchObject({ code: "E_DISCONNECTED" });
    expect(disconnected).toEqual(["replaced"]);
    await expect(h.router.with({ waitForProviderMs: 20 }).call("com.acme.crm", "crm.hang")).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
    doc2.expose("crm.hang", () => "doc2");
    await expect(h.router.call("com.acme.crm", "crm.hang")).resolves.toBe("doc2");
  });

  test("after an iframe load, a channel that does not answer is closed", async () => {
    h = harness({ probeMs: 30 });
    const inst = h.instance("com.acme.crm", "b1");
    const doc = await inst.open();
    const closed = vi.fn();
    h.router.onChannel("b1", (e) => { if (e.type === "disconnected") closed(e.reason); });
    inst.frame.load();
    await sleep(60);
    expect(closed).not.toHaveBeenCalled(); // it answered the probe
    doc.close();
    await sleep(10);
    expect(closed).toHaveBeenCalledWith("bye");
  });

  test("an iframe removed and inserted again: its new window's documents are the instance's", async () => {
    h = harness();
    const inst = h.instance("com.acme.crm", "b1");
    const doc = await inst.open();
    doc.expose("crm.where", () => "first");
    await sleep(5);
    await expect(h.router.call("com.acme.crm", "crm.where")).resolves.toBe("first");
    doc.close();
    inst.reinsert();
    const again = await inst.open();
    again.expose("crm.where", () => "again");
    await sleep(5);
    await expect(h.router.call("com.acme.crm", "crm.where")).resolves.toBe("again");
    expect(h.router.stats().instances).toBe(1);
  });

  test("a window that is no instance's iframe's is still ignored", async () => {
    h = harness();
    const inst = h.instance("com.acme.crm", "b1");
    inst.reinsert();
    inst.frame.contentWindow = {}; // the new window is not the iframe's
    await expect(inst.open({ timeoutMs: 50 })).rejects.toMatchObject({ code: "E_TARGET_UNAVAILABLE" });
  });

  test("detach rejects pending calls and frees the instance", async () => {
    h = harness();
    const doc = await h.instance("com.acme.crm", "b1").open();
    doc.expose("crm.hang", () => new Promise(() => {}));
    await sleep(5);
    const p = h.router.call("com.acme.crm", "crm.hang");
    await sleep(5);
    h.router.detach("b1");
    await expect(p).rejects.toMatchObject({ code: "E_DISCONNECTED" });
    expect(h.router.stats().instances).toBe(0);
  });

  test("a detached document learns at once: its pending calls fail with E_DISCONNECTED", async () => {
    h = harness();
    h.router.expose("erp.hang", () => new Promise(() => {}));
    const doc = await h.instance("com.acme.crm", "b1").open();
    const states: string[] = [];
    doc.onState((s) => states.push(s));
    const p = doc.call("host", "erp.hang").catch((e) => e);
    await sleep(5);
    h.router.detach("b1");
    await expect(p).resolves.toMatchObject({ code: "E_DISCONNECTED" });
    expect(states).toEqual(["disconnected"]);
  });

  test("after a disconnect, new calls, ports and subscriptions fail at once", async () => {
    h = harness();
    const doc = await h.instance("com.acme.crm", "b1").open();
    h.router.detach("b1");
    await sleep(5);
    const t0 = Date.now();
    await expect(doc.call("host", "erp.any")).rejects.toMatchObject({ code: "E_DISCONNECTED" });
    await expect(doc.requestPort("bulk")).rejects.toMatchObject({ code: "E_DISCONNECTED" });
    await expect(doc.on("orders.created", () => {}, { from: "host" }).subscribed).rejects.toMatchObject({ code: "E_DISCONNECTED" });
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  test("an additional port carries the same identity", async () => {
    h = harness();
    let seen: Source | undefined;
    h.router.expose("erp.whoami", (ctx: { caller: Source }) => { seen = ctx.caller; return 1; });
    const inst = h.instance("com.acme.crm", "b1");
    const doc = await inst.open();
    const worker = await inst.aux(doc);
    await worker.call("host", "erp.whoami");
    expect(seen).toEqual({ kind: "app", appId: "com.acme.crm", instanceId: "b1" });
    worker.expose("crm.inWorker", () => "worker");
    await expect(h.router.call("com.acme.crm", "crm.inWorker")).resolves.toBe("worker");
  });

  test("loader documents reach graft.boot.* only, and app documents never do", async () => {
    h = harness();
    h.router.expose("graft.boot.status", () => "boot", { loader: true });
    h.router.expose("erp.getOrder", () => "order");
    const inst = h.instance("com.acme.crm", "b1");
    const loader = await inst.open({ role: "loader" });
    await expect(loader.call("host", "graft.boot.status")).resolves.toBe("boot");
    await expect(loader.call("host", "erp.getOrder")).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
    const app = await inst.open();
    await expect(app.call("host", "graft.boot.status")).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
    await expect(app.call("host", "erp.getOrder")).resolves.toBe("order");
  });

  test("a live app document cannot become a loader; a new document after it can", async () => {
    h = harness({ loaderGateMs: 30 });
    h.router.expose("graft.boot.status", () => "boot", { loader: true });
    h.router.expose("erp.ping", () => "pong");
    const inst = h.instance("com.acme.crm", "b1");
    const app = await inst.open();
    app.ready();
    await sleep(5);
    // The same, still running document says hello as a loader: refused, and it keeps working.
    await expect(inst.open({ role: "loader" })).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
    await expect(app.call("host", "erp.ping")).resolves.toBe("pong");
    // Its document is gone (no bye: a navigation), then a loader comes: accepted.
    (app as unknown as { link: { port: MessagePort } }).link.port.close();
    const loader = await inst.open({ role: "loader" });
    await expect(loader.call("host", "graft.boot.status")).resolves.toBe("boot");
  });

  test("an app document that is not ready yet cannot become a loader either", async () => {
    h = harness({ loaderGateMs: 30 });
    h.router.expose("graft.boot.status", () => "boot", { loader: true });
    const inst = h.instance("com.acme.crm", "b1");
    await inst.open();
    await expect(inst.open({ role: "loader" })).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
  });

  test("methods, events and additional ports of a document are bounded", async () => {
    h = harness({ limits: { methods: 2, events: 1, ports: 2 } });
    const inst = h.instance("com.acme.crm", "b1");
    const doc = await inst.open();
    for (const m of ["crm.a", "crm.b", "crm.c"]) doc.expose(m, () => m);
    doc.declareEvent("crm.one");
    doc.declareEvent("crm.two");
    await sleep(5);
    expect(h.router.stats().channelList[0]).toMatchObject({ methods: 2 });
    await expect(h.router.call("com.acme.crm", "crm.b")).resolves.toBe("crm.b");
    await expect(h.router.call("com.acme.crm", "crm.c", [], { waitForProviderMs: 20 })).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
    // A third port closes the one quiet longest.
    const first = await inst.aux(doc);
    await sleep(2);
    const second = await inst.aux(doc);
    second.expose("crm.inWorker", () => "second");
    await sleep(2);
    const third = await inst.aux(doc);
    third.expose("crm.third", () => "third");
    await sleep(5);
    expect(h.router.stats().channelList.filter((c) => c.aux)).toHaveLength(2);
    expect(first.state).toBe("disconnected");
    await expect(h.router.call("com.acme.crm", "crm.third")).resolves.toBe("third");
  });

  test("the message rate counts a document and its additional ports together", async () => {
    h = harness({ limits: { messageRate: 20 } });
    h.router.expose("erp.n", () => 1);
    const inst = h.instance("com.acme.crm", "b1");
    const doc = await inst.open();
    const worker = await inst.aux(doc);
    await sleep(1100);
    const results = await Promise.allSettled([...Array.from({ length: 15 }, () => doc.call("host", "erp.n")), ...Array.from({ length: 15 }, () => worker.call("host", "erp.n"))]);
    const refused = results.filter((r) => r.status === "rejected" && (r.reason as { code?: string }).code === "E_BACKPRESSURE");
    expect(refused.length).toBeGreaterThan(0);
  });

  test("window messages of an instance are bounded per second", async () => {
    h = harness({ limits: { windowRate: 3 } });
    const items: unknown[] = [];
    h.router.onChannel("*", (e) => { if (e.type === "diag") items.push(...e.items); });
    const inst = h.instance("com.acme.crm", "b1");
    for (let i = 0; i < 6; i++) inst.post({ graft: "diag", items: [{ message: "boom " + i }] });
    await sleep(5);
    expect(items).toHaveLength(3);
  });

  test("diag messages from a known window are reported, others ignored", async () => {
    h = harness();
    const items: unknown[] = [];
    h.router.onChannel("*", (e) => { if (e.type === "diag") items.push(...e.items); });
    const inst = h.instance("com.acme.crm", "b1");
    inst.post({ graft: "diag", items: [{ message: "boom" }] });
    inst.post({ graft: "diag", items: [{ message: "spoofed" }] }, "https://evil.example");
    await sleep(5);
    expect(items).toEqual([expect.objectContaining({ kind: "error", message: "boom" })]);
  });

  test("a message over the size limit fails with E_MESSAGE_TOO_LARGE; transferred buffers do not count", async () => {
    h = harness({ limits: { messageBytes: 1024 } });
    const seen = vi.fn((x: unknown) => (x instanceof ArrayBuffer ? x.byteLength : String(x).length));
    h.router.expose("erp.take", seen);
    const ep = await h.instance("com.acme.crm", "b1").open();
    await expect(ep.call("host", "erp.take", "x".repeat(100))).resolves.toBe(100);
    const big = ep.call("host", "erp.take", "x".repeat(1000));
    await expect(big).rejects.toMatchObject({ code: "E_MESSAGE_TOO_LARGE", detail: { limit: 1024 } });
    await expect(ep.call("host", "erp.take", new ArrayBuffer(4096))).rejects.toMatchObject({ code: "E_MESSAGE_TOO_LARGE" });
    await expect(ep.call("host", "erp.take", transfer(new ArrayBuffer(4096)))).resolves.toBe(4096);
    expect(seen).toHaveBeenCalledTimes(2);
  });

  test("a result or an awaited event over the size limit fails whoever waits for it", async () => {
    h = harness({ limits: { messageBytes: 1024 } });
    const ep = await h.instance("com.acme.crm", "b1").open();
    ep.expose("crm.dump", () => "y".repeat(2000));
    await expect(h.router.call("com.acme.crm", "crm.dump", [])).rejects.toMatchObject({ code: "E_MESSAGE_TOO_LARGE" });
    const got = vi.fn();
    await h.router.on("crm.big", got, { from: "com.acme.crm" }).subscribed;
    await expect(ep.emit("crm.big", "z".repeat(2000), { await: true })).rejects.toMatchObject({ code: "E_MESSAGE_TOO_LARGE" });
    expect(got).not.toHaveBeenCalled();
  });

  test("malformed messages do not get through", async () => {
    h = harness({ limits: { violations: 2 } });
    const doc = await h.instance("com.acme.crm", "b1").open();
    const closed = vi.fn();
    h.router.onChannel("b1", (e) => { if (e.type === "disconnected") closed(e.reason); });
    const port = (doc as unknown as { link: { port: MessagePort } }).link.port;
    for (let i = 0; i < 3; i++) port.postMessage({ t: "nonsense" });
    await sleep(10);
    expect(closed).toHaveBeenCalledWith("protocol violations");
  });
});
