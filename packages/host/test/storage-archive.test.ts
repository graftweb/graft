import { afterEach, describe, expect, test } from "vitest";
import { readZipDirectory } from "@graftweb/pack";
import { memoryBackend } from "../src/storage/backends.js";
import { StorageService } from "../src/storage/service.js";
import { FakeRouter } from "./storage-helpers.js";

const services: StorageService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.close();
});

async function setup() {
  const service = await StorageService.create({ backend: memoryBackend(), router: new FakeRouter(), resolveApp: () => ({ storage: {} }), broadcast: null, coalesceMs: 1 });
  services.push(service);
  return service.storage;
}

const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e as { code?: string }).code ?? String(e));
const archiveOf = async (s: ReadableStream<Uint8Array>) => new Blob([await new Response(s).arrayBuffer()], { type: "application/zip" });

describe("storage export and import", () => {
  test("a domain round-trips with its tree, types and metadata", async () => {
    const storage = await setup();
    const root = await storage.domain("app:com.acme.notes").root();
    await root.file("notes/today.txt").writeText("hello", { createParents: true, meta: { pinned: "1" } });
    await root.file("big.bin").write(new Uint8Array(300_000).map((_, i) => i % 251), { type: "application/octet-stream" });
    await root.dir("empty/inner").create();
    await root.dir("notes").setMeta({ color: "blue" });

    const zip = await archiveOf(storage.export("app:com.acme.notes"));
    // A standard ZIP (this reader lists files only).
    const names = readZipDirectory(new Uint8Array(await zip.arrayBuffer()), { maxEntries: 100, maxFileSize: 1e9, maxTotalSize: 1e9 }).map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(["files/notes/today.txt", "files/big.bin", "graft-storage.json"]));

    const result = await storage.import("app:com.acme.copy", zip);
    expect(result).toEqual({ files: 2, directories: 3, removed: 0 });
    const copy = await storage.domain("app:com.acme.copy").root();
    expect(await copy.file("notes/today.txt").readText()).toBe("hello");
    expect((await copy.file("notes/today.txt").stat()).meta).toEqual({ pinned: "1" });
    expect((await copy.dir("notes").stat()).meta).toEqual({ color: "blue" });
    const big = await copy.file("big.bin").bytes();
    expect(big.length).toBe(300_000);
    expect(big[1000]).toBe(1000 % 251);
    expect((await copy.file("big.bin").stat()).type).toBe("application/octet-stream");
    expect(await copy.dir("empty/inner").exists()).toBe(true);
  });

  test("import merges by default; replace removes what the archive does not have", async () => {
    const storage = await setup();
    const src = await storage.domain("app:a.app").root();
    await src.file("keep.txt").writeText("new");
    const zip = await archiveOf(storage.export("app:a.app"));

    const dst = await storage.domain("app:b.app").root();
    await dst.file("keep.txt").writeText("old");
    await dst.file("extra/x.txt").writeText("x", { createParents: true });
    expect(await storage.import("app:b.app", zip)).toEqual({ files: 1, directories: 0, removed: 0 });
    expect(await dst.file("keep.txt").readText()).toBe("new");
    expect(await dst.file("extra/x.txt").exists()).toBe(true);

    expect(await storage.import("app:b.app", zip, { replace: true })).toEqual({ files: 1, directories: 0, removed: 1 });
    expect(await dst.dir("extra").exists()).toBe(false);
    expect(await dst.file("keep.txt").readText()).toBe("new");
  });

  test("a damaged or foreign archive is refused and leaves the file as it was", async () => {
    const storage = await setup();
    const src = await storage.domain("app:a.app").root();
    await src.file("f.txt").writeText("original text");
    const bytes = new Uint8Array(await (await archiveOf(storage.export("app:a.app"))).arrayBuffer());

    const dst = await storage.domain("app:c.app").root();
    await dst.file("f.txt").writeText("before");
    // A byte offset: decoding the archive as text would shift it after any byte that is not UTF-8 (CRCs, DOS dates).
    const needle = new TextEncoder().encode("original text");
    const at = bytes.findIndex((_, i) => needle.every((b, j) => bytes[i + j] === b));
    const damaged = bytes.slice();
    damaged[at] = "X".charCodeAt(0);
    expect(await code(storage.import("app:c.app", new Blob([damaged])))).toBe("E_STORAGE_INVALID");
    expect(await dst.file("f.txt").readText()).toBe("before");

    expect(await code(storage.import("app:c.app", new Blob(["not a zip"])))).toBe("E_STORAGE_INVALID");
  });

  test("entry names cannot escape the domain", async () => {
    const storage = await setup();
    const { writeZip } = await import("@graftweb/pack");
    const index = JSON.stringify({ format: "graft-storage", version: 1, domain: "app:x.app", nodes: {} });
    const zip = await writeZip([
      { name: "graft-storage.json", data: new TextEncoder().encode(index) },
      { name: "files/../escape.txt", data: new TextEncoder().encode("x") },
    ]);
    expect(await code(storage.import("app:d.app", new Blob([zip as BlobPart])))).toBe("E_STORAGE_INVALID");
  });
});
