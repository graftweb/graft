#!/usr/bin/env node
// The release of @graftweb/runtime before the one being built, whose hashed files the new site carries
// (packages/runtime/build.mjs, GRAFT_RUNTIME_PREVIOUS). Usage: node scripts/release/previous-runtime.mjs <version> <dir>
// packages/runtime/previous.json pins it: { "version", "integrity" } (npm's dist.integrity of its tarball). This
// downloads that tarball with npm pack, checks it against the integrity, unpacks it into <dir> and prints the package's
// root. It fails when the tarball does not match, and when npm has a later release before <version> than the pinned one
// (update previous.json: docs/contributing/release.md). Without previous.json it prints nothing: the site then carries
// no older files.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [target, dirArg] = process.argv.slice(2);
if (!target || !dirArg) throw new Error("usage: previous-runtime.mjs <version> <dir>");
const pin = fileURLToPath(new URL("../../packages/runtime/previous.json", import.meta.url));
if (!existsSync(pin)) {
  console.error("previous-runtime: no packages/runtime/previous.json, so the site carries no files of an older release");
  process.exit(0);
}
const { version, integrity } = JSON.parse(await readFile(pin, "utf8"));
const NAME = "@graftweb/runtime";

/** [major, minor, patch, pre]: pre is Infinity for a release, N for -rc.N. */
const parse = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(v);
  return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? Infinity : +m[4]] : null;
};
const compare = (a, b) => { for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1; return 0; };
const want = parse(target.replace(/^v/, ""));
if (!want) throw new Error("previous-runtime: " + target + " is not X.Y.Z or X.Y.Z-rc.N");
if (!parse(version) || compare(parse(version), want) >= 0) throw new Error("previous-runtime: previous.json pins " + version + ", which is not before " + target);

const npm = (args) => execFileSync("npm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const published = JSON.parse(npm(["view", NAME, "versions", "--json"]));
const latest = published.map((v) => [v, parse(v)]).filter(([, p]) => p && p[3] === Infinity && compare(p, want) < 0).sort(([, a], [, b]) => compare(a, b)).pop()?.[0];
if (latest !== version) {
  throw new Error("previous-runtime: previous.json pins " + version + ", but the last release of " + NAME + " before " + target + " is " + latest + ": update packages/runtime/previous.json (docs/contributing/release.md)");
}

const dir = resolve(dirArg);
await rm(dir, { recursive: true, force: true });
await mkdir(dir, { recursive: true });
const [{ filename }] = JSON.parse(npm(["pack", NAME + "@" + version, "--json", "--pack-destination", dir]));
const tarball = join(dir, filename);
const got = "sha512-" + createHash("sha512").update(await readFile(tarball)).digest("base64");
if (got !== integrity) throw new Error("previous-runtime: " + filename + " has integrity " + got + ", previous.json pins " + integrity);
execFileSync("tar", ["-xzf", tarball, "-C", dir]);
console.log(join(dir, "package"));
