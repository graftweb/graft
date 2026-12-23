import { expect, test } from "vitest";
import { VERSION } from "../src/index.js";

test("package loads", () => {
  expect(VERSION).toMatch(/^\d+\.\d+\.\d+/); // 0.0.0 in the repository; a release sets it
});
