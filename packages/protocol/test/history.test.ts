import { describe, expect, test } from "vitest";
import {
  decodeFrameName, encodeFrameName, HISTORY_LIMITS, HISTORY_VERSION, isHistoryAppMessage, isHistoryHostMessage,
  type HistorySeed,
} from "../src/index.js";
import { manifestSchema, validateManifest } from "../src/manifest/validate.js";

const base = { graft: 1, id: "com.example.app", version: "1.0.0" };

describe("manifest routing", () => {
  test("bindable defaults to false", () => {
    const r = validateManifest(base);
    expect(r.ok && r.manifest.routing).toEqual({ bindable: false });
  });
  test("bindable true", () => {
    const r = validateManifest({ ...base, routing: { bindable: true } });
    expect(r.ok && r.manifest.routing).toEqual({ bindable: true });
    expect(r.issues).toEqual([]);
  });
  test("routing is not an extra field", () => {
    const r = validateManifest({ ...base, routing: { bindable: true } });
    expect(r.ok && r.manifest.extra).toEqual({});
  });
  test("wrong types are errors", () => {
    expect(validateManifest({ ...base, routing: true }).ok).toBe(false);
    expect(validateManifest({ ...base, routing: { bindable: "yes" } }).ok).toBe(false);
  });
  test("the host's options in the manifest are warnings", () => {
    const r = validateManifest({ ...base, routing: { bindable: true, scope: "/app", other: 1 } });
    expect(r.ok).toBe(true);
    expect(r.issues.map((i) => [i.severity, i.path, i.code, !!i.hint])).toEqual([
      ["warning", "routing.scope", "unknown-field", true],
      ["warning", "routing.other", "unknown-field", false],
    ]);
  });
  test("an MPA can be bindable without a warning", () => {
    const r = validateManifest({ ...base, routes: { mode: "static" }, routing: { bindable: true } });
    expect(r.ok && r.issues).toEqual([]);
  });
  test("schema", () => {
    expect(manifestSchema.properties.routing.properties.bindable).toMatchObject({ type: "boolean", default: false });
  });
});

describe("history messages", () => {
  const app = [
    { graft: "history", t: "ready", route: "/", mode: "host", v: 1 },
    { graft: "history", t: "ready", route: "/a", state: { x: 1 }, mode: "isolated", v: 1, ack: 3 },
    { graft: "history", t: "push", route: "/b", state: null, user: true, ack: 0 },
    { graft: "history", t: "push", route: "/b", user: false, arrived: true, scroll: { x: 0, y: 120 }, ack: 2 },
    { graft: "history", t: "replace", route: "/c", ack: 1 },
    { graft: "history", t: "replace", route: "/c", real: true, ack: 1 },
    { graft: "history", t: "go", delta: -2, ack: 4 },
    { graft: "history", t: "title", title: "Orders" },
  ];
  const badApp = [
    null, "history", { graft: "history" }, { graft: "diag", t: "push" },
    { graft: "history", t: "ready", route: "a", mode: "host", v: 1 },
    { graft: "history", t: "ready", route: "/", mode: "tab", v: 1 },
    { graft: "history", t: "push", route: "/b", ack: 0 },
    { graft: "history", t: "push", route: "/b", user: true, ack: -1 },
    { graft: "history", t: "push", route: "/b", user: true, ack: 1.5 },
    { graft: "history", t: "push", route: "/b", user: true, ack: 0, scroll: { x: "0", y: 0 } },
    { graft: "history", t: "replace", route: 5, ack: 0 },
    { graft: "history", t: "go", delta: 0, ack: 0 },
    { graft: "history", t: "go", delta: 1.5, ack: 0 },
    { graft: "history", t: "title", title: 5 },
    { graft: "history", t: "title" },
    { graft: "history", t: "pop", route: "/", i: 0, length: 1, seq: 1, cause: "traverse" },
  ];
  const host = [
    { graft: "history", t: "pop", route: "/", i: 0, length: 1, seq: 1, cause: "traverse" },
    { graft: "history", t: "pop", route: "/x", state: [1], scroll: { x: 1, y: 2 }, i: 3, length: 5, seq: 9, cause: "host" },
    { graft: "history", t: "sync", i: 1, length: 2 },
    { graft: "history", t: "sync", i: 1, length: 2, state: null, seq: 0 },
    { graft: "history", t: "sync", i: 1, length: 2, seed: { v: 1, route: "/", i: 1, length: 2, host: "https://h.example", mode: "host" } },
  ];
  const badHost = [
    { graft: "history", t: "pop", route: "/", i: 0, length: 1, seq: 1, cause: "other" },
    { graft: "history", t: "pop", route: "/", i: -1, length: 1, seq: 1, cause: "host" },
    { graft: "history", t: "sync", i: 1 },
    { graft: "history", t: "sync", i: 1, length: 2, seed: { v: 2, route: "/", i: 1, length: 2, host: "h", mode: "host" } },
    { graft: "history", t: "ready", route: "/", mode: "host", v: 1 },
  ];
  test.each(app)("app message %j", (m) => expect(isHistoryAppMessage(m)).toBe(true));
  test.each(badApp)("not an app message %j", (m) => expect(isHistoryAppMessage(m)).toBe(false));
  test.each(host)("host message %j", (m) => expect(isHistoryHostMessage(m)).toBe(true));
  test.each(badHost)("not a host message %j", (m) => expect(isHistoryHostMessage(m)).toBe(false));
});

describe("frame name seed", () => {
  const seed: HistorySeed = { v: HISTORY_VERSION, route: "/42?tab=a", state: { n: 1, s: "x", a: [true, null] }, i: 3, length: 5, host: "https://erp.example", mode: "host" };

  test("without a seed the name is the plain prefix", () => {
    expect(encodeFrameName("com.acme.app")).toBe("graft:com.acme.app");
    expect(decodeFrameName("graft:com.acme.app")).toEqual({ appId: "com.acme.app", seed: null });
  });
  test("round trip", () => {
    const name = encodeFrameName("com.acme.app", seed)!;
    expect(name.startsWith("graft:com.acme.app\n")).toBe(true);
    expect(decodeFrameName(name)).toEqual({ appId: "com.acme.app", seed });
  });
  test("titles", () => {
    const name = encodeFrameName("com.acme.app", { ...seed, titles: true })!;
    expect(decodeFrameName(name)!.seed).toEqual({ ...seed, titles: true });
    expect(decodeFrameName(encodeFrameName("com.acme.app", seed)!)!.seed).not.toHaveProperty("titles");
    expect(decodeFrameName("graft:a\n" + JSON.stringify({ ...seed, titles: "yes" }))!.seed).toBeNull();
  });
  test("seq", () => {
    expect(decodeFrameName(encodeFrameName("a.b.c", { ...seed, seq: 7 })!)!.seed!.seq).toBe(7);
    expect(decodeFrameName("graft:a.b.c\n" + JSON.stringify({ ...seed, seq: -1 }))!.seed).toBeNull();
  });
  test("state null and no state stay apart", () => {
    const withNull = decodeFrameName(encodeFrameName("a.b.c", { ...seed, state: null })!)!.seed!;
    expect("state" in withNull && withNull.state).toBe(null);
    const { state: _s, ...noState } = seed;
    const without = decodeFrameName(encodeFrameName("a.b.c", noState)!)!.seed!;
    expect("state" in without).toBe(false);
    expect(without.ref).toBeUndefined();
  });
  test("a state that is not plain JSON is left out", () => {
    for (const state of [new Map(), new Date(0), { d: new Date(0) }, [1, , 3], { n: NaN }, { u: undefined }, 1n]) {
      const s = decodeFrameName(encodeFrameName("a.b.c", { ...seed, state })!)!.seed!;
      expect(s.ref).toBe(true);
      expect("state" in s).toBe(false);
    }
  });
  test("a state over the seed limit is left out", () => {
    const big = "x".repeat(HISTORY_LIMITS.seedStateBytes);
    const s = decodeFrameName(encodeFrameName("a.b.c", { ...seed, state: big })!)!.seed!;
    expect(s).toEqual({ ...seed, state: undefined, ref: true });
    const fits = "x".repeat(HISTORY_LIMITS.seedStateBytes - 2);
    expect(decodeFrameName(encodeFrameName("a.b.c", { ...seed, state: fits })!)!.seed!.state).toBe(fits);
  });
  test("sizes are UTF-8 bytes", () => {
    // Fewer UTF-16 code units than the limit, more bytes.
    const wide = "中".repeat(Math.ceil(HISTORY_LIMITS.seedStateBytes / 3));
    expect(decodeFrameName(encodeFrameName("a.b.c", { ...seed, state: wide })!)!.seed!.ref).toBe(true);
  });
  test("a name over the whole limit is refused", () => {
    expect(encodeFrameName("a.b.c", { ...seed, route: "/" + "a".repeat(HISTORY_LIMITS.frameNameBytes) })).toBeNull();
  });
  test("ref given by the caller is kept", () => {
    expect(decodeFrameName(encodeFrameName("a.b.c", { ...seed, ref: true })!)!.seed).toEqual({ ...seed, state: undefined, ref: true });
  });
  test("not Graft names and broken seeds", () => {
    expect(decodeFrameName("")).toBeNull();
    expect(decodeFrameName("other")).toBeNull();
    expect(decodeFrameName("graft:")).toBeNull();
    expect(decodeFrameName("graft:a.b.c\n{")).toEqual({ appId: "a.b.c", seed: null });
    expect(decodeFrameName("graft:a.b.c\n" + JSON.stringify({ ...seed, v: 2 }))).toEqual({ appId: "a.b.c", seed: null });
    expect(decodeFrameName("graft:a.b.c\n" + JSON.stringify({ ...seed, route: "x" }))).toEqual({ appId: "a.b.c", seed: null });
    expect(decodeFrameName("graft:a.b.c\n" + JSON.stringify({ ...seed, mode: "tab" }))).toEqual({ appId: "a.b.c", seed: null });
  });
});
