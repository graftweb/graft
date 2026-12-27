import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
// @ts-expect-error: plain JavaScript
import { label } from "./run-options.mjs";

/** Clears this run's results of apps.spec.ts (a failed test restarts the worker, so not in a beforeAll). */
export default function setup(): void {
  for (const b of ["chromium", "firefox", "webkit"]) rmSync(fileURLToPath(new URL("./results/" + label + "-" + b + ".jsonl", import.meta.url)), { force: true });
}
