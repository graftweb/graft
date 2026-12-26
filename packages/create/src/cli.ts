#!/usr/bin/env node
import { relative } from "node:path";
import { TEMPLATES, scaffold, type Template } from "./index.js";

const USAGE = `usage: npm create @graftweb <dir> -- [--template ${TEMPLATES.join("|")}] [--id <appId>] [--name <name>]`;

export async function main(argv: string[], out: (s: string) => void = (s) => process.stdout.write(s + "\n")): Promise<number> {
  const opt = (flag: string) => {
    const i = argv.indexOf(flag);
    if (i < 0) return undefined;
    const v = argv[i + 1];
    argv.splice(i, 2);
    return v;
  };
  const template = opt("--template") ?? opt("-t");
  const id = opt("--id");
  const name = opt("--name");
  const dir = argv[0];
  if (!dir || argv.includes("--help") || argv.includes("-h")) {
    out(USAGE);
    return dir ? 0 : 2;
  }
  try {
    const r = await scaffold({ dir, ...(template ? { template: template as Template } : {}), ...(id ? { id } : {}), ...(name ? { name } : {}) });
    const rel = relative(process.cwd(), r.dir) || ".";
    out(`Created ${r.id} in ${rel} (template ${r.template}).\n`);
    const next =
      r.template === "vanilla"
        ? "npm run pack      # writes the .graft"
        : r.template === "host"
          ? "npm run dev       # the host, and the runtime origin its apps run on"
          : r.template === "fullstack"
            ? "npm run dev       # rootstock dev and the app in a simulated host: /__graft/dev\n  npm test          # the backend's unit tests\n  npm run build     # writes the .graft and the .rootstock"
            : "npm run dev       # the app in a simulated host: /__graft/dev\n  npm run build     # writes the .graft";
    out(`  cd ${rel}\n  npm install\n  ${next}`);
    return 0;
  } catch (e) {
    out(String((e as Error).message));
    return 1;
  }
}

const invoked = process.argv[1] && /(?:^|[\\/])(cli\.js|graftweb-create)$/.test(process.argv[1]);
if (invoked) main(process.argv.slice(2)).then((code) => process.exit(code));
