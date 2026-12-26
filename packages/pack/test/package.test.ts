import { describe, expect, test } from "vitest";
import { importPackage, normalizePackagePath, readZipDirectory, readZipEntry, writeZip } from "../src/index.js";

import * as zips from "./fixtures/zips.js";

const fixture = async (n: keyof typeof zips) => Uint8Array.from(atob(zips[n]), (c) => c.charCodeAt(0));
const manifest = (extra: object = {}) => JSON.stringify({ graft: 1, id: "com.acme.test", version: "1.0.0", ...extra });
const limits = { maxEntries: 100, maxFileSize: 1e6, maxTotalSize: 1e7 };

describe("zip", () => {
  test("round trip, stored and deflated", async () => {
    const enc = new TextEncoder();
    const files = [
      { name: "a.txt", data: enc.encode("hello") },
      { name: "dir/b.txt", data: enc.encode("x".repeat(10_000)) },
      { name: "名前.txt", data: new Uint8Array([0, 1, 2, 255]) },
    ];
    const z = await writeZip(files);
    const dir = readZipDirectory(z, limits);
    expect(dir.map((e) => [e.name, e.method])).toEqual([["a.txt", 0], ["dir/b.txt", 8], ["名前.txt", 0]]);
    for (let i = 0; i < files.length; i++) expect(await readZipEntry(z, dir[i]!)).toEqual(files[i]!.data);
  });

  test("equal input gives equal bytes", async () => {
    const f = [{ name: "a", data: new TextEncoder().encode("y".repeat(500)) }];
    expect(await writeZip(f)).toEqual(await writeZip(f));
  });

  test("reads a Python-made archive with ZIP64 extra fields", async () => {
    const z = await fixture("pythonNestedZip64");
    const dir = readZipDirectory(z, limits);
    expect(dir.map((e) => e.name).sort()).toEqual(["app/big.txt", "app/graft.json", "app/index.html"]);
    const big = dir.find((e) => e.name === "app/big.txt")!;
    expect((await readZipEntry(z, big)).length).toBe(1000);
  });

  test("rejects symbolic links", async () => {
    expect(() => readZipDirectory(new Uint8Array(0), limits)).toThrow(/not a ZIP/);
    try {
      readZipDirectory(await fixture("symlink"), limits);
      expect.unreachable();
    } catch (e) {
      expect((e as { code: string }).code).toBe("symlink");
    }
  });

  test("limits and CRC", async () => {
    const z = await writeZip([{ name: "a", data: new Uint8Array(2000) }]);
    expect(() => readZipDirectory(z, { ...limits, maxFileSize: 1000 })).toThrow(/larger than/);
    const bad = z.slice();
    const dir = readZipDirectory(bad, limits);
    bad[30 + 1 + 5] = 7; // a byte of the deflated body
    await expect(readZipEntry(bad, dir[0]!)).rejects.toThrow();
  });
});

describe("normalizePackagePath", () => {
  test("rules", () => {
    expect(normalizePackagePath("a/b.js")).toEqual({ ok: true, path: "/a/b.js" });
    expect(normalizePackagePath("/e\u0301.txt")).toEqual({ ok: true, path: "/\u00e9.txt" });
    for (const bad of ["/a/../b", "/a//b", "/./a", "/a\\b", "/a\u0000", "/__graft/x", "/"]) expect(normalizePackagePath(bad).ok).toBe(false);
  });
});

describe("importPackage", () => {
  test("from a file map", async () => {
    const r = await importPackage({ files: { "graft.json": manifest(), "index.html": "<p>hi</p>", "assets/app.js": "1", "a.wasm": new Uint8Array([0, 97, 115, 109]) } },
      { now: () => new Date(0) });
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    expect(Object.keys(r.index.files)).toEqual(["/a.wasm", "/assets/app.js", "/graft.json", "/index.html"]);
    expect(r.index.files["/index.html"]).toMatchObject({ s: 9, t: "text/html; charset=utf-8" });
    expect(r.index.files["/a.wasm"]!.t).toBe("application/wasm");
    expect(r.index.files["/assets/app.js"]!.h).toBe("6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b");
    expect(r.blobs.size).toBe(4);
    expect(r.index.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(r.index.createdAt).toBe("1970-01-01T00:00:00.000Z");
  });

  test("path patterns that could hang the install are refused", async () => {
    const r = await importPackage({ files: { "graft.json": manifest({ headers: [{ source: "/*a*a*a*a*a*a*b", headers: { "Content-Type": "text/plain" } }] }), ["a".repeat(200)]: "x" } });
    expect(r.ok).toBe(false);
    expect(r.issues.map((i) => i.code)).toContain("pattern-limit");
  });

  test("the content hash depends on content only", async () => {
    const files = { "graft.json": manifest(), "index.html": "a" };
    const a = await importPackage({ files }, { now: () => new Date(0) });
    const b = await importPackage({ files }, { now: () => new Date(1e12), provenance: { via: "upload" } });
    const c = await importPackage({ files: { ...files, "index.html": "b" } });
    if (!a.ok || !b.ok || !c.ok) throw new Error("import failed");
    expect(a.index.contentHash).toBe(b.index.contentHash);
    expect(a.index.contentHash).not.toBe(c.index.contentHash);
  });

  test("from a .graft archive, its files in one folder", async () => {
    const r = await importPackage(await fixture("pythonNestedZip64"));
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    expect(Object.keys(r.index.files).sort()).toEqual(["/big.txt", "/graft.json", "/index.html"]);
    expect(r.issues.map((i) => i.code)).toEqual(["nested"]);
    expect(r.index.appId).toBe("com.acme.py");
  });

  test("from a Blob made by writeZip", async () => {
    const enc = new TextEncoder();
    const z = await writeZip([{ name: "graft.json", data: enc.encode(manifest()) }, { name: "index.html", data: enc.encode("x") }]);
    const r = await importPackage(new Blob([z as BlobPart]));
    expect(r.ok).toBe(true);
  });

  test("problems are reported, not thrown", async () => {
    const codes = async (files: Record<string, string>) => {
      const r = await importPackage({ files });
      return r.issues.filter((i) => i.severity === "error").map((i) => i.code);
    };
    expect(await codes({ "index.html": "x" })).toEqual(["missing-manifest"]);
    expect(await codes({ "graft.json": "{", "index.html": "x" })).toEqual(["json"]);
    expect(await codes({ "graft.json": manifest(), "a.html": "x" })).toEqual(["missing-file"]);
    expect(await codes({ "graft.json": manifest(), "index.html": "x", "__graft/sw.js": "x" })).toEqual(["path"]);
    const warn = await importPackage({ files: { "graft.json": manifest(), "index.html": "x", "A.js": "1", "a.js": "2" } });
    expect(warn.issues.map((i) => i.code)).toEqual(["case"]);
  });

  test("limits", async () => {
    const r = await importPackage({ files: { "graft.json": manifest(), "index.html": "x".repeat(100) } }, { limits: { maxFileSize: 50 } });
    expect(r.ok).toBe(false);
    expect(r.issues[0]!.code).toBe("file-too-large");
  });

  test("manifest Content-Type rules override the extension", async () => {
    const r = await importPackage({ files: { "graft.json": manifest({ headers: [{ source: "/data/**", headers: { "Content-Type": "application/x-ndjson" } }] }), "index.html": "x", "data/a.log": "{}" } });
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    expect(r.index.files["/data/a.log"]!.t).toBe("application/x-ndjson");
  });

  test("a derived app id", async () => {
    const r = await importPackage({ files: { "graft.json": manifest(), "index.html": "x" } }, { appId: "com.acme.test--draft-1" });
    if (!r.ok) throw new Error();
    expect(r.index.appId).toBe("com.acme.test--draft-1");
    expect(r.index.manifest.id).toBe("com.acme.test");
  });
});
