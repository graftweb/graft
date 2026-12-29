// @vitest-environment happy-dom
import { beforeAll, expect, test } from "vitest";

const api = () => (globalThis as unknown as { __graftContext: { apply(c: unknown): void } }).__graftContext;
const root = () => document.documentElement;

beforeAll(async () => {
  // In an iframe, named by the host.
  Object.defineProperty(window, "parent", { value: {}, configurable: true });
  window.name = 'graft:com.acme.x\n{"ctx":{"theme":"dark","locale":"zh-CN"}}';
  await import("../src/context.js");
});

test("the frame name's context is on <html> before the app connects", () => {
  expect(root().dataset.graftTheme).toBe("dark");
  expect(root().dataset.graftLocale).toBe("zh-CN");
  const css = document.adoptedStyleSheets.map((s) => [...s.cssRules].map((r) => r.cssText).join("")).join("");
  expect(css.replace(/\s/g, "")).toContain("color-scheme:dark");
});

test("the SDK keeps it in step with app.context, taking only what is valid", () => {
  api().apply({ theme: { mode: "light", tokens: { a: "b" } }, locale: "en" });
  expect([root().dataset.graftTheme, root().dataset.graftLocale]).toEqual(["light", "en"]);
  api().apply({ theme: { mode: "neon" }, locale: "not a tag" });
  expect([root().dataset.graftTheme, root().dataset.graftLocale]).toEqual([undefined, undefined]);
});
