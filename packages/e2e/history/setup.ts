import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

export default function setup(): void {
  rmSync(fileURLToPath(new URL("./results/", import.meta.url)), { recursive: true, force: true });
}
