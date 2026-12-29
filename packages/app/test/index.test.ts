import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { VERSION } from "../src/index.js";

test("package loads", () => {
  expect(VERSION).toMatch(/^\d+\.\d+\.\d+/); // 0.0.0 in the repository; a release sets it
});

test("the main entry never loads @graftweb/app/ui: an app that does not import it is not affected by it", () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(join(src, file), "utf8");
    for (const m of text.matchAll(/(?:from|import\()\s*"(\.\.?\/[^"]+)\.js"/g)) visit(join(dirname(file), m[1]! + ".ts"));
  };
  visit("index.ts");
  expect(seen.size).toBeGreaterThan(3);
  expect([...seen]).not.toContain("ui.ts");
});
