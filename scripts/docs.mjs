#!/usr/bin/env node
// Generated documentation: docs/guide/errors.md from ERROR_INFO of @graftweb/protocol (run after npm run build).
//   npm run docs                 write it
//   npm run docs -- --check      fail when it is not what the sources say (CI)
// It also warns about English design documents (docs/design/en) whose Chinese source changed since the translation:
// each starts with <!-- source: ../<file> sha256:<first 12 hex digits of the source's SHA-256> -->.
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { ERROR_CODES, ERROR_INFO } from "../packages/protocol/dist/index.js";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const check = process.argv.includes("--check");

const AREAS = {
  communication: { title: "Communication", intro: "Calls, events and streams between the host and apps." },
  apps: { title: "Apps: install, loading, instances", intro: "The host's registry, the runtime origin and running instances." },
  storage: {
    title: "Storage",
    intro: "Every storage error has the POSIX name of its kind in `detail.errno`, so code written against `node:fs/promises` can use `@graftweb/app-fs`, which throws Node-style errors.",
  },
};

/** The first sentence. */
const summary = (s) => s.split(/(?<=\.) /)[0];

function errorsPage() {
  const out = [
    "# Error codes",
    "",
    "<!-- Generated from packages/protocol/src/error-info.ts by `npm run docs`: edit that file, not this one. -->",
    "",
    "Every failure in Graft is a `GraftError` with a stable `code`, a `message`, often a `hint` written to be acted on, and sometimes a `detail` object. Test for a code with `isGraftError(e, \"E_TIMEOUT\")` or `e.code`. A code from a newer peer that this version does not know is kept as it is. The same table is `ERROR_INFO` of `@graftweb/protocol`, for tools.",
    "",
  ];
  for (const [area, { title, intro }] of Object.entries(AREAS)) {
    const codes = ERROR_CODES.filter((c) => ERROR_INFO[c].area === area);
    out.push("## " + title, "", intro, "", "| Code | When |", "|---|---|");
    for (const c of codes) out.push(`| [\`${c}\`](#${c.toLowerCase()}) | ${summary(ERROR_INFO[c].meaning)} |`);
    out.push("");
    for (const c of codes) {
      const i = ERROR_INFO[c];
      out.push("### " + c, "", i.meaning, "", "- **Raised by:** " + i.thrownBy, "- **What to do:** " + i.handle);
      if (i.detail) out.push("- **`detail`:** " + i.detail);
      out.push("");
    }
  }
  return out.join("\n");
}

const pages = { "../docs/guide/errors.md": errorsPage() };
let stale = 0;
for (const [rel, text] of Object.entries(pages)) {
  const file = here(rel);
  if (check) {
    const now = await readFile(file, "utf8").catch(() => "");
    if (now !== text) { console.error(`${rel.slice(3)} is out of date: run npm run build && npm run docs`); stale++; }
  } else {
    await writeFile(file, text);
    console.log("wrote " + rel.slice(3));
  }
}
const en = here("../docs/design/en/");
for (const name of (await readdir(en)).filter((n) => n.endsWith(".md"))) {
  const m = /^<!-- source: (\S+) sha256:([0-9a-f]{12}) -->/.exec(await readFile(en + name, "utf8"));
  if (!m) continue;
  const source = await readFile(new URL(m[1], "file://" + en + name), "utf8").catch(() => null);
  const now = source === null ? "missing" : createHash("sha256").update(source).digest("hex").slice(0, 12);
  const msg = `docs/design/en/${name} translates ${m[1]} as of sha256:${m[2]}; it is now ${now}: update the translation and its source line`;
  if (now !== m[2]) console.warn(process.env.GITHUB_ACTIONS ? `::warning file=docs/design/en/${name}::${msg}` : "warning: " + msg);
}
process.exit(stale ? 1 : 0);
