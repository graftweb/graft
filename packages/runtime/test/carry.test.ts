import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
// @ts-expect-error: plain ES module of the build, without types
import { carryPrevious } from "../carry.mjs";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function tree(files: Record<string, string>): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "graft-carry-"));
  dirs.push(d);
  for (const [p, c] of Object.entries(files)) {
    await mkdir(dirname(join(d, p)), { recursive: true });
    await writeFile(join(d, p), c);
  }
  return d;
}

const previous = (sdkChunks: Record<string, string[]>, files: Record<string, string> = {}) =>
  tree({
    "package.json": JSON.stringify({ name: "@graftweb/runtime", version: "0.9.0" }),
    "dist/site.json": JSON.stringify({ loader: "/__graft/init-0123456789.js", sdkChunks }),
    "dist/site/__graft/init-0123456789.js": "old loader",
    "dist/site/__graft/init.html": "old page",
    "dist/site/__graft/sdk/app.js": "old sdk",
    "dist/site/__graft/sdk/chunks/storage-OLD.js": "old storage",
    "dist/site/__graft/sdk/chunks/chunk-SAME.js": "same",
    ...files,
  });

describe("carrying the previous release's hashed files", () => {
  test("copies its loader and SDK chunks, and nothing else", async () => {
    const root = await previous({ "app.js": [], "chunks/storage-OLD.js": [], "chunks/chunk-SAME.js": [] });
    const out = await tree({ "__graft/init.html": "new page", "__graft/sdk/app.js": "new sdk", "__graft/sdk/chunks/chunk-SAME.js": "same" });
    expect(await carryPrevious(root, out)).toEqual({
      version: "0.9.0",
      files: ["/__graft/init-0123456789.js", "/__graft/sdk/chunks/storage-OLD.js", "/__graft/sdk/chunks/chunk-SAME.js"],
    });
    expect(await readFile(join(out, "__graft/init-0123456789.js"), "utf8")).toBe("old loader");
    expect(await readFile(join(out, "__graft/sdk/chunks/storage-OLD.js"), "utf8")).toBe("old storage");
    expect(await readFile(join(out, "__graft/init.html"), "utf8")).toBe("new page");
    expect(await readFile(join(out, "__graft/sdk/app.js"), "utf8")).toBe("new sdk");
  });

  test("refuses a file whose name this build has with other contents", async () => {
    const root = await previous({ "chunks/chunk-SAME.js": [] });
    const out = await tree({ "__graft/sdk/chunks/chunk-SAME.js": "different" });
    await expect(carryPrevious(root, out)).rejects.toThrow(/differs/);
  });

  test("refuses names outside the hashed files", async () => {
    for (const name of ["chunks/../../init.html", "chunks/x/y.js", "sw.js"]) {
      const root = await previous({ [name]: [] });
      await expect(carryPrevious(root, await tree({}))).rejects.toThrow(/not a hashed file/);
    }
  });
});
