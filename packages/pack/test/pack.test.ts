import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { checkPackage, formatIssues, importPackage, packFiles } from "../src/index.js";
import { main } from "../src/cli.js";
import { readDirectory } from "../src/node.js";

const manifest = { graft: 1, id: "dev.graft.test.hello", version: "1.0.0", name: "Hello" };
const files = { "graft.json": JSON.stringify(manifest), "index.html": "<!doctype html><h1>hi</h1>", "assets/app.js": "console.log(1)" };

describe("packFiles", () => {
  test("a package written as .graft checks to the same content hash", async () => {
    const r = await packFiles(files);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const fromFiles = await importPackage({ files });
    const back = await checkPackage(r.bytes);
    expect(back.ok && fromFiles.ok && back.index.contentHash === fromFiles.index.contentHash).toBe(true);
    expect(r.index.appId).toBe("dev.graft.test.hello");
  });

  test("the manifest option replaces graft.json", async () => {
    const r = await packFiles({ "index.html": "x" }, { manifest: { ...manifest, version: "2.0.0" } });
    expect(r.ok && r.index.version).toBe("2.0.0");
  });

  test("invalid packages report issues with paths", async () => {
    const r = await packFiles({ "index.html": "x", "graft.json": JSON.stringify({ graft: 1, id: "Bad Id", version: "x" }) });
    expect(r.ok).toBe(false);
    const text = formatIssues(r.issues);
    expect(text).toContain("graft.json");
    expect(text).toMatch(/^error/m);
    const missing = await packFiles({ "index.html": "x" });
    expect(missing.ok).toBe(false);
    expect(missing.issues.map((i) => i.code)).toContain("missing-manifest");
  });
});

describe("the graft command", () => {
  let dir: string;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function fixture(): Promise<string> {
    dir = await mkdtemp(join(tmpdir(), "graft-pack-"));
    await mkdir(join(dir, "assets"));
    for (const [p, c] of Object.entries(files)) await writeFile(join(dir, p), c);
    await writeFile(join(dir, ".DS_Store"), "ignored");
    return dir;
  }

  test("check and pack a directory, then check the .graft", async () => {
    const d = await fixture();
    expect(Object.keys(await readDirectory(d)).sort()).toEqual(["assets/app.js", "graft.json", "index.html"]);
    const lines: string[] = [];
    expect(await main(["check", d], (s) => lines.push(s))).toBe(0);
    expect(lines.join("\n")).toContain("ok: dev.graft.test.hello@1.0.0, 3 files");
    const out = join(d, "out.graft");
    expect(await main(["pack", d, "-o", out], (s) => lines.push(s))).toBe(0);
    expect((await readFile(out)).length).toBeGreaterThan(100);
    const json: string[] = [];
    expect(await main(["check", out, "--json"], (s) => json.push(s))).toBe(0);
    expect(JSON.parse(json[0]!)).toMatchObject({ ok: true, appId: "dev.graft.test.hello", files: 3 });
  });

  test("invalid input and usage", async () => {
    const d = await fixture();
    await writeFile(join(d, "graft.json"), "{ not json");
    const lines: string[] = [];
    expect(await main(["check", d], (s) => lines.push(s))).toBe(1);
    expect(lines.join("\n")).toContain("[json]");
    expect(await main([], (s) => lines.push(s))).toBe(2);
  });
});
