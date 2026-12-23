#!/usr/bin/env node
// Makes every published package trust .github/workflows/publish.yml of webpodjs/graft (npm trusted publishing), so
// that releases after the first are published by the workflow, without a token. Needs an npm with "npm trust"
// (a recent npm; --npm "npx -y npm@latest" works too) and a maintainer logged in; asks for one-time passwords as npm
// wants them. Packages that trust the workflow already are skipped. Without "npm trust" it prints what to set on
// npmjs.com instead.
//
//   node scripts/release/trust.mjs [--dry-run] [--npm <command>] [--otp <code>]
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { PACKAGES } from "./packages.mjs";

const REPOSITORY = "webpodjs/graft";
const WORKFLOW = "publish.yml";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
const dryRun = args.includes("--dry-run");
const npm = (opt("--npm") ?? "npm").split(" ");
let otp = opt("--otp");

const exec = (argv) => {
  const r = spawnSync(npm[0], [...npm.slice(1), ...argv], { encoding: "utf8" });
  return { ok: r.status === 0, out: (r.stdout ?? "") + (r.stderr ?? "") };
};

if (!exec(["trust", "--help"]).ok) {
  console.log("This npm has no 'npm trust' command (" + exec(["--version"]).out.trim() + "). Run with --npm \"npx -y npm@latest\", or set it up by hand:");
  console.log("on each page below: Trusted Publisher → GitHub Actions; organization or user webpodjs, repository graft, workflow " + WORKFLOW + ", no environment.\n");
  for (const { name } of PACKAGES) console.log("  https://www.npmjs.com/package/" + name + "/access");
  process.exit(0);
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
const askOtp = async (why) => {
  if (!process.stdin.isTTY) throw new Error(why + "; pass --otp <code>");
  return (await rl.question(why + " — one-time password: ")).trim();
};
const needsOtp = (out) => /EOTP|one-time password|OTP/i.test(out);

let changed = 0;
for (const { name } of PACKAGES) {
  const list = exec(["trust", "list", name, "--json"]);
  if (list.ok && list.out.includes(REPOSITORY) && list.out.includes(WORKFLOW)) {
    console.log(name + ": trusts " + REPOSITORY + "/" + WORKFLOW + " already");
    continue;
  }
  for (;;) {
    const argv = ["trust", "github", name, "--file", WORKFLOW, "--repository", REPOSITORY, "--allow-publish", "--yes"];
    if (dryRun) argv.push("--dry-run");
    // "npm trust" does not declare --otp, so "--otp <code>" would leave the code as a positional argument.
    if (otp) argv.push("--otp=" + otp);
    const r = exec(argv);
    if (r.ok) {
      console.log(name + ": " + (dryRun ? "would trust " : "trusts ") + REPOSITORY + "/" + WORKFLOW);
      changed++;
      break;
    }
    if (needsOtp(r.out) && !dryRun) {
      otp = await askOtp(otp ? "the one-time password was refused or has expired" : "npm asks for a one-time password");
      continue;
    }
    console.error(name + ": " + r.out.trim());
    console.error("stopped; run this again once fixed (packages that trust the workflow already are skipped).");
    rl.close();
    process.exit(1);
  }
}
rl.close();
console.log("\n" + changed + " packages " + (dryRun ? "would be" : "were") + " set up. Releases now go: tag vX.Y.Z → release.yml → publish.yml.");
