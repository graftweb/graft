import { describe, expect, test } from "vitest";
import { encodeFrameName, decodeFrameName, HISTORY_LIMITS } from "../src/history.js";
import { frameContextOf, readFrameContext, withFrameContext } from "../src/frame-context.js";

const seed = { v: 1 as const, route: "/orders", i: 0, length: 1, host: "h1", mode: "host" as const };

describe("frame context", () => {
  test("only the theme's mode and a language tag", () => {
    expect(frameContextOf({ theme: { mode: "dark", tokens: { a: "b" } } as never, locale: "zh-Hant-TW" })).toEqual({ theme: "dark", locale: "zh-Hant-TW" });
    expect(frameContextOf({ theme: { mode: "sepia" }, locale: "en_US" })).toBeNull();
    expect(frameContextOf({ locale: "x".repeat(9) })).toBeNull();
    expect(frameContextOf({ locale: "en-" + "abcdefgh-".repeat(4) + "a" })).toBeNull(); // over 35 characters
    expect(frameContextOf(null)).toBeNull();
  });

  test("a name without a seed gets one with ctx only; the history seed reads as none", () => {
    const name = withFrameContext("graft:com.acme.x", { theme: "light", locale: "en" });
    expect(name).toBe('graft:com.acme.x\n{"ctx":{"theme":"light","locale":"en"}}');
    expect(readFrameContext(name)).toEqual({ theme: "light", locale: "en" });
    expect(decodeFrameName(name)).toEqual({ appId: "com.acme.x", seed: null });
  });

  test("a seed keeps reading as it was", () => {
    const base = encodeFrameName("com.acme.x", seed)!;
    const name = withFrameContext(base, { theme: "dark" });
    expect(decodeFrameName(name)).toEqual(decodeFrameName(base));
    expect(readFrameContext(name)).toEqual({ theme: "dark" });
    // Rewriting replaces the context, it does not add another.
    expect(readFrameContext(withFrameContext(name, { locale: "fr" }))).toEqual({ locale: "fr" });
  });

  test("left out when there is none, the name is not Graft's, or it would be too long", () => {
    expect(withFrameContext("graft:a", null)).toBe("graft:a");
    expect(withFrameContext("other", { theme: "dark" })).toBe("other");
    const long = "graft:a\n" + JSON.stringify({ pad: "x".repeat(HISTORY_LIMITS.frameNameBytes - 30) });
    expect(withFrameContext(long, { theme: "dark", locale: "en-US" })).toBe(long);
    expect(readFrameContext("graft:a\n{not json")).toBeNull();
    expect(readFrameContext('graft:a\n{"ctx":{"theme":"red","locale":"<b>"}}')).toBeNull();
  });
});
