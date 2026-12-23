// Builds the Vite example app the examples scenarios install (examples/apps/vite-orders), once.
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export default function globalSetup() {
  const dir = fileURLToPath(new URL("../../examples/apps/vite-orders/", import.meta.url));
  if (existsSync(dir + "dist/files.json")) return;
  execSync("npm install --no-audit --no-fund && npm run build", { cwd: dir, stdio: "inherit" });
}
