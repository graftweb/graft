import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Clears the Playwright browsers' results; those of safari.mjs (other labels) stay. */
export default function setup(): void {
  for (const b of ["chromium", "firefox", "webkit"]) rmSync(fileURLToPath(new URL("./results/" + b + ".jsonl", import.meta.url)), { force: true });
}
