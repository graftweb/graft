#!/usr/bin/env node
// Installs and builds the host router pages: node build.mjs [plain,react-router,...] [--no-install].
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const all = ["react-router", "vue-router", "next", "sveltekit", "angular"];
const argv = process.argv.slice(2);
const names = (argv.find((a) => !a.startsWith("--"))?.split(",") ?? all).filter((n) => n !== "plain");
const run = (dir, args) => {
  console.log("[" + dir + "] npm " + args.join(" "));
  const r = spawnSync("npm", args, { cwd: here("./" + dir), stdio: "inherit", env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", NG_CLI_ANALYTICS: "false" }, shell: process.platform === "win32" });
  if (r.status !== 0) throw new Error(dir + ": npm " + args.join(" ") + " failed");
};
for (const n of names) {
  if (!all.includes(n)) throw new Error("unknown host page " + n + "; pages: plain (no build), " + all.join(", "));
  if (!argv.includes("--no-install")) run(n, [existsSync(here("./" + n + "/package-lock.json")) ? "ci" : "install", "--no-audit", "--no-fund"]);
  run(n, ["run", "build"]);
}
