#!/usr/bin/env node
// Installs and builds the test apps of apps.json: one directory per build group under apps/, each with its own
// dependencies (they are not workspaces of the monorepo).
//
//   node build.mjs                  every app
//   node build.mjs rr7,vue,mpa      some apps (and the groups they need)
//   node build.mjs --no-install     build only
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const apps = JSON.parse(readFileSync(here("./apps.json"), "utf8"));
const argv = process.argv.slice(2);
const noInstall = argv.includes("--no-install");
const names = (argv.find((a) => !a.startsWith("--"))?.split(",") ?? Object.keys(apps));
for (const n of names) if (!apps[n]) throw new Error("unknown app " + n + "; apps: " + Object.keys(apps).join(", "));

function run(cwd, cmd, args, env = {}) {
  console.log("[" + cwd + "] " + Object.entries(env).map(([k, v]) => k + "=" + v + " ").join("") + cmd + " " + args.join(" "));
  const r = spawnSync(cmd, args, { cwd: here("./apps/" + cwd), stdio: "inherit", env: { ...process.env, ...env }, shell: process.platform === "win32" });
  if (r.status !== 0) throw new Error(cwd + ": " + cmd + " " + args.join(" ") + " failed");
}
function install(group, extra = []) {
  if (noInstall) return;
  const lock = existsSync(here("./apps/" + group + "/package-lock.json"));
  run(group, "npm", [lock ? "ci" : "install", "--no-audit", "--no-fund", ...extra]);
}

// The vite and ng22 groups build several apps from src/<app>; the directory name of an app is its dist name.
const distName = (n) => apps[n].dir.split("/").pop();
const groups = [...new Set(names.map((n) => apps[n].build))];
for (const g of groups) {
  const mine = names.filter((n) => apps[n].build === g);
  if (g === "vite" || g === "ng22") {
    install(g, ["--legacy-peer-deps"]);
    for (const n of mine) run(g, "npx", ["vite", "build", "-c", "vite.config.mjs"], { APP: distName(n) });
  } else if (g === "sveltekit") {
    install(g);
    run(g, "npx", ["vite", "build"]);
  } else if (g === "rr8-framework") {
    install(g);
    run(g, "npx", ["react-router", "build"]);
  } else if (g === "next") {
    install(g);
    run(g, "npx", ["next", "build"], { NEXT_TELEMETRY_DISABLED: "1" });
  } else if (g === "nuxt") {
    install(g);
    run(g, "npx", ["nuxi", "generate"], { NUXT_TELEMETRY_DISABLED: "1" });
  } else throw new Error("unknown build group " + g);
}
for (const n of names) if (!existsSync(here("./" + apps[n].dir))) throw new Error(n + ": no build output in " + apps[n].dir);
console.log("built " + names.join(", "));
