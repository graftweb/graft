import { describe, expect, test } from "vitest";
import {
  GraftError,
  HOST_SOURCE,
  appSource,
  assertName,
  collectTransferables,
  defineContract,
  draftAppId,
  event,
  fromWireError,
  isAppToHostMessage,
  isHelloMessage,
  isTransferred,
  isValidAppId,
  isValidPattern,
  matchAccess,
  matchPattern,
  method,
  negotiateVersion,
  parseDerivedAppId,
  toWireError,
  transfer,
  unwrapTransfers,
} from "../src/index.js";

describe("errors", () => {
  test("GraftError round-trips through the wire form", () => {
    const e = new GraftError("E_ACCESS_DENIED", "no", { detail: { a: 1 }, hint: "add it" });
    const back = fromWireError(structuredClone(toWireError(e)));
    expect(back).toBeInstanceOf(GraftError);
    expect(back.code).toBe("E_ACCESS_DENIED");
    expect(back.message).toBe("no");
    expect(back.detail).toEqual({ a: 1 });
    expect(back.hint).toBe("add it");
  });

  test("plain errors become E_REMOTE and keep their name", () => {
    const w = toWireError(new TypeError("bad"));
    expect(w).toMatchObject({ code: "E_REMOTE", name: "TypeError", message: "bad" });
    expect(w.stack).toBeUndefined();
    expect(toWireError(new Error("x"), true).stack).toBeTypeOf("string");
    expect(fromWireError(w).remoteName).toBe("TypeError");
  });

  test("uncloneable detail is dropped; codes of a newer peer are kept, malformed ones become E_PROTOCOL", () => {
    expect(toWireError(new GraftError("E_REMOTE", "x", { detail: () => 1 })).detail).toBeUndefined();
    expect(fromWireError({ code: "E_FROM_THE_FUTURE", message: "m" }).code).toBe("E_FROM_THE_FUTURE");
    expect(fromWireError({ code: "nope", message: "m" }).code).toBe("E_PROTOCOL");
    expect(fromWireError(null).code).toBe("E_PROTOCOL");
  });

  test("causes are kept", () => {
    const e = new GraftError("E_REMOTE", "outer", { cause: new Error("inner") });
    expect(fromWireError(toWireError(e)).cause).toMatchObject({ message: "inner" });
  });
});

describe("names", () => {
  test("valid and invalid names", () => {
    expect(() => assertName("orders.create")).not.toThrow();
    expect(() => assertName("ui.theme-changed")).not.toThrow();
    expect(() => assertName("erp.getOrder")).not.toThrow();
    for (const bad of ["", "1a", "a..b", "a.", ".a", "a b", "a_b", "x".repeat(129)]) {
      expect(() => assertName(bad)).toThrow(expect.objectContaining({ code: "E_INVALID_NAME" }));
    }
  });

  test("graft.* is reserved", () => {
    expect(() => assertName("graft.fs.connect")).toThrow(expect.objectContaining({ code: "E_RESERVED" }));
    expect(() => assertName("graft")).toThrow(expect.objectContaining({ code: "E_RESERVED" }));
    expect(() => assertName("graftx.a")).not.toThrow();
    expect(() => assertName("graft.fs.connect", "name", true)).not.toThrow();
  });

  test("patterns", () => {
    expect(isValidPattern("orders.*")).toBe(true);
    expect(isValidPattern("orders.created")).toBe(true);
    expect(isValidPattern("*")).toBe(false);
    expect(isValidPattern("orders.*.x")).toBe(false);
    expect(matchPattern("orders.*", "orders.created")).toBe(true);
    expect(matchPattern("orders.*", "orders.line.added")).toBe(true);
    expect(matchPattern("orders.*", "orders")).toBe(false);
    expect(matchPattern("orders.*", "ordersx.a")).toBe(false);
    expect(matchPattern("a.b", "a.b")).toBe(true);
  });

  test("app ids and derived ids", () => {
    expect(isValidAppId("com.acme.erp")).toBe(true);
    expect(isValidAppId("crm")).toBe(true);
    expect(isValidAppId("ab")).toBe(false);
    expect(isValidAppId("Com.acme")).toBe(false);
    expect(isValidAppId("com.acme--x")).toBe(false);
    const d = draftAppId("com.acme.crm", 3);
    expect(d).toBe("com.acme.crm--draft-3");
    expect(parseDerivedAppId(d)).toEqual({ base: "com.acme.crm", draft: 3 });
    expect(parseDerivedAppId("com.acme.crm")).toBeNull();
    expect(parseDerivedAppId("com.acme.crm--draft-x")).toBeNull();
  });
});

describe("access lists", () => {
  const crm = appSource("com.acme.crm", "i1");
  const other = appSource("org.other", "i2");
  const draft = appSource("com.acme.crm--draft-2", "i3");

  test("star, host and patterns", () => {
    expect(matchAccess("*", crm)).toBe(true);
    expect(matchAccess("host", crm)).toBe(false);
    expect(matchAccess("host", HOST_SOURCE)).toBe(true);
    expect(matchAccess(["com.acme.*"], crm)).toBe(true);
    expect(matchAccess(["com.acme.*"], other)).toBe(false);
    expect(matchAccess(["com.acme.*"], appSource("com.acme", "i"))).toBe(false);
    expect(matchAccess(["org.other"], other)).toBe(true);
    expect(matchAccess(["host"], HOST_SOURCE)).toBe(true);
    expect(matchAccess(["com.acme.*"], HOST_SOURCE)).toBe(false);
  });

  test("prefix patterns never match derived ids", () => {
    expect(matchAccess(["com.acme.*"], draft)).toBe(false);
    expect(matchAccess(["com.acme.crm--draft-2"], draft)).toBe(true);
    expect(matchAccess("*", draft)).toBe(true);
  });
});

describe("transfer", () => {
  test("collects buffers behind views, ports and nested values", () => {
    const a = new ArrayBuffer(8);
    const b = new Uint8Array(new ArrayBuffer(4));
    const { port1 } = new MessageChannel();
    const found = collectTransferables({ a, list: [b, { port1 }], m: new Map([["k", a]]) });
    expect(found.length).toBe(3);
    expect(found.includes(a)).toBe(true);
    expect(found.includes(b.buffer)).toBe(true);
    expect(found.includes(port1)).toBe(true);
    port1.close();
  });

  test("unwrapTransfers replaces markers and gathers their lists", () => {
    const a = new ArrayBuffer(8);
    const marked = transfer({ data: a });
    expect(isTransferred(marked)).toBe(true);
    const { values, xs } = unwrapTransfers([1, marked]);
    expect(values).toEqual([1, { data: a }]);
    expect(xs).toEqual([a]);
  });
});

describe("contracts", () => {
  test("names and flags", () => {
    const Erp = defineContract("erp", {
      methods: { getOrder: method<(id: string) => { id: string }>() },
      events: { beforeDelete: event<{ id: string }>({ await: true, cancelable: true }), changed: event<{ id: string }>() },
    });
    expect(Erp.methods.getOrder.name).toBe("erp.getOrder");
    expect(Erp.events.beforeDelete).toMatchObject({ name: "erp.beforeDelete", await: true, cancelable: true });
    expect(Erp.events.changed).toMatchObject({ await: false, cancelable: false });
  });

  test("validation", () => {
    expect(() => defineContract("graft", {})).toThrow(expect.objectContaining({ code: "E_RESERVED" }));
    expect(() => defineContract("graft.fs", {})).toThrow(expect.objectContaining({ code: "E_RESERVED" }));
    expect(() => defineContract("graft", {}, true)).not.toThrow();
    expect(() => defineContract("erp", { methods: { "bad_name": method() } })).toThrow(expect.objectContaining({ code: "E_INVALID_NAME" }));
    expect(() => defineContract("1erp", {})).toThrow(expect.objectContaining({ code: "E_INVALID_NAME" }));
  });
});

describe("wire", () => {
  test("version negotiation", () => {
    expect(negotiateVersion([1, 1])).toBe(1);
    expect(negotiateVersion([1, 3], [1, 2])).toBe(2);
    expect(negotiateVersion([2, 3], [1, 1])).toBeNull();
  });

  test("hello", () => {
    expect(isHelloMessage({ graft: "hello", v: [1, 1], role: "app", sdk: "0.0.0", caps: [] })).toBe(true);
    expect(isHelloMessage({ graft: "hello", v: [1], role: "app", sdk: "0.0.0", caps: [] })).toBe(false);
    expect(isHelloMessage({ graft: "hello", v: [1, 1], role: "root", sdk: "0.0.0", caps: [] })).toBe(false);
  });

  test("app-to-host validation", () => {
    expect(isAppToHostMessage({ t: "call", id: 1, to: { kind: "host" }, m: "a.b", a: [] })).toBe(true);
    expect(isAppToHostMessage({ t: "call", id: -1, to: { kind: "host" }, m: "a.b", a: [] })).toBe(false);
    expect(isAppToHostMessage({ t: "call", id: 1, to: { kind: "x" }, m: "a.b", a: [] })).toBe(false);
    expect(isAppToHostMessage({ t: "sub", id: 2, sid: 1, ev: "a.*", from: "*", prio: 0 })).toBe(true);
    expect(isAppToHostMessage({ t: "emit", ev: "a.b", p: 1, wait: false, cancelable: false })).toBe(true);
    // Messages only the host sends
    expect(isAppToHostMessage({ t: "ev", ev: "a", p: 1, from: { kind: "host" }, sids: [], wait: false, cancelable: false })).toBe(false);
    expect(isAppToHostMessage({ t: "interest", add: [], del: [] })).toBe(false);
    // Batches do not nest
    expect(isAppToHostMessage({ t: "batch", ms: [{ t: "ping" }] })).toBe(true);
    expect(isAppToHostMessage({ t: "batch", ms: [{ t: "batch", ms: [] }] })).toBe(false);
    expect(isAppToHostMessage(null)).toBe(false);
  });
});
