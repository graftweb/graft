#!/usr/bin/env node
/**
 * graft check <dir | file.graft> [--json]
 * graft pack <dir> [-o file.graft] [--json]
 */
import { writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { formatIssues } from "./pack.js";
import { checkPath, packDirectory } from "./node.js";

const USAGE = `usage:
  graft check <dir | file.graft> [--json]   check a package as a host would
  graft pack <dir> [-o file.graft] [--json] check and write a .graft`;

export async function main(argv: string[], out: (s: string) => void = (s) => process.stdout.write(s + "\n")): Promise<number> {
  const [command, ...rest] = argv;
  const json = rest.includes("--json");
  const args = rest.filter((a) => a !== "--json");
  const o = args.indexOf("-o");
  const output = o >= 0 ? args[o + 1] : undefined;
  if (o >= 0) args.splice(o, 2);
  const target = args[0];
  if ((command !== "check" && command !== "pack") || !target) {
    out(USAGE);
    return 2;
  }
  if (command === "check") {
    const r = await checkPath(resolve(target));
    if (json) out(JSON.stringify({ ok: r.ok, issues: r.issues, ...(r.ok ? { appId: r.index.appId, version: r.index.version, contentHash: r.index.contentHash, files: Object.keys(r.index.files).length } : {}) }, null, 2));
    else {
      if (r.issues.length) out(formatIssues(r.issues));
      out(r.ok ? `ok: ${r.index.appId}@${r.index.version}, ${Object.keys(r.index.files).length} files, content hash ${r.index.contentHash.slice(0, 12)}` : "the package is not valid");
    }
    return r.ok ? 0 : 1;
  }
  const r = await packDirectory(resolve(target));
  if (!r.ok) {
    if (json) out(JSON.stringify({ ok: false, issues: r.issues }, null, 2));
    else out(formatIssues(r.issues) + "\nthe package is not valid");
    return 1;
  }
  const file = resolve(output ?? `${r.index.appId}-${r.index.version}.graft`);
  await writeFile(file, r.bytes);
  if (json) out(JSON.stringify({ ok: true, file, bytes: r.bytes.length, appId: r.index.appId, version: r.index.version, contentHash: r.index.contentHash, issues: r.issues }, null, 2));
  else {
    if (r.issues.length) out(formatIssues(r.issues));
    out(`wrote ${basename(file)}: ${r.index.appId}@${r.index.version}, ${Object.keys(r.index.files).length} files, ${r.bytes.length} bytes`);
  }
  return 0;
}

const invoked = process.argv[1] && /(?:^|[\\/])(cli\.js|graft)$/.test(process.argv[1]);
if (invoked) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(String(e instanceof Error ? e.stack : e) + "\n");
      process.exit(1);
    },
  );
}
