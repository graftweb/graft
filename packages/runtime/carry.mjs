// The hashed files of an earlier release in a new site (build.mjs, GRAFT_RUNTIME_PREVIOUS).
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const HASHED = [/^__graft\/init-[0-9a-f]+\.js$/, /^__graft\/sdk\/chunks\/[\w-]+\.js$/];

/**
 * Copies the release's own hashed files (its loader and SDK chunks, as its dist/site.json lists them) from the root of
 * its @graftweb/runtime package into the site directory out, and returns what site.json records about them. A file
 * this build has too must be the same.
 */
export async function carryPrevious(root, out) {
  const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const site = JSON.parse(await readFile(join(root, "dist/site.json"), "utf8"));
  const files = [site.loader.replace(/^\//, ""), ...Object.keys(site.sdkChunks).filter((k) => k !== "app.js").map((k) => "__graft/sdk/" + k)];
  for (const f of files) {
    if (!HASHED.some((re) => re.test(f))) throw new Error("GRAFT_RUNTIME_PREVIOUS: " + f + " is not a hashed file of the site");
    const from = join(root, "dist/site", f);
    const mine = await readFile(join(out, f)).catch(() => null);
    if (mine === null) {
      await mkdir(dirname(join(out, f)), { recursive: true });
      await copyFile(from, join(out, f));
    } else if (!mine.equals(await readFile(from))) {
      throw new Error("GRAFT_RUNTIME_PREVIOUS: " + f + " differs from the file of this build with the same name");
    }
  }
  console.log("runtime site: carries " + files.length + " hashed files of @graftweb/runtime " + version);
  return { version, files: files.map((f) => "/" + f) };
}
