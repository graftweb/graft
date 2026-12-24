import { describe, expect, test } from "vitest";
import { cloneSizeOver } from "../src/rpc/size.js";

describe("clone size estimate", () => {
  test("strings, buffers and nested values add up; under the limit is undefined", () => {
    expect(cloneSizeOver([{ a: "x".repeat(10) }], [], 1000)).toBeUndefined();
    expect(cloneSizeOver([{ a: "x".repeat(600) }], [], 1000)).toBeGreaterThan(1000);
    expect(cloneSizeOver([[new Uint8Array(2000)]], [], 1000)).toBeGreaterThanOrEqual(2000);
    expect(cloneSizeOver([new Map([["k", new ArrayBuffer(2000)]])], [], 1000)).toBeGreaterThanOrEqual(2000);
  });

  test("a buffer counts once however many views share it, and not at all when transferred", () => {
    const buf = new ArrayBuffer(600);
    expect(cloneSizeOver([[new Uint8Array(buf), new Uint16Array(buf), buf]], [], 1000)).toBeUndefined();
    const big = new ArrayBuffer(5000);
    expect(cloneSizeOver([{ data: new Uint8Array(big) }], [big], 1000)).toBeUndefined();
  });

  test("cycles end the walk", () => {
    const o: Record<string, unknown> = { s: "x" };
    o.self = o;
    expect(cloneSizeOver([o], [], 1000)).toBeUndefined();
  });
});
