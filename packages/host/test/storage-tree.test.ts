import { beforeEach, describe, expect, test } from "vitest";
import { isStorageError } from "@graftweb/protocol";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { idbBackend, memoryBackend } from "../src/storage/backends.js";
import type { StorageBackend } from "../src/storage/backend.js";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

type Kind = "memory" | "idb";
let kind: Kind = "memory";

async function make(inlineMax?: number): Promise<StorageBackend> {
  const o = inlineMax === undefined ? { graceMs: 0 } : { graceMs: 0, inlineMax };
  return kind === "memory" ? memoryBackend(o) : idbBackend({ ...o, indexedDB: new IDBFactory() });
}

async function domain(inlineMax?: number) {
  const backend = await make(inlineMax);
  return { backend, d: await backend.openDomain("app:com.example.notes", { create: true }) };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (isStorageError(e)) return e.code;
    throw e;
  }
  return "ok";
}

describe.each([
  ["memory", "inline", undefined],
  ["memory", "objects", 0],
  ["idb", "inline", undefined],
  ["idb", "objects", 0],
] as const)("%s backend (%s contents)", (k, _name, inlineMax) => {
  beforeEach(() => {
    kind = k;
  });

  test("write, read, stat, list", async () => {
    const { d } = await domain(inlineMax);
    await d.mkdir("a/b", { recursive: true });
    const w = await d.write("a/b/c.txt", enc("hello"), { type: "text/plain" });
    expect(w.value).toMatchObject({ name: "c.txt", path: "a/b/c.txt", kind: "file", size: 5, type: "text/plain" });
    expect(w.changes).toEqual([{ type: "create", path: "a/b/c.txt", kind: "file", etag: w.value.etag, size: 5 }]);
    expect(dec((await d.read("a/b/c.txt")).data)).toBe("hello");
    expect(dec((await d.read("/a/b/c.txt/", 1, 3)).data)).toBe("ell");
    expect(await (await d.blob("a/b/c.txt")).text()).toBe("hello");
    const list = await d.list("a/b");
    expect(list.entries.map((e) => e.name)).toEqual(["c.txt"]);
    expect((await d.stat("")).kind).toBe("directory");
  });

  test("overwrite changes etag; ifMatch and ifNoneMatch", async () => {
    const { d } = await domain(inlineMax);
    const a = await d.write("f", enc("1"));
    expect(await code(d.write("f", enc("x"), { ifNoneMatch: "*" }))).toBe("E_STORAGE_EXISTS");
    const b = await d.write("f", enc("22"), { ifMatch: a.value.etag });
    expect(b.value.etag).not.toBe(a.value.etag);
    expect(b.changes[0]!.type).toBe("modify");
    expect(await code(d.write("f", enc("3"), { ifMatch: a.value.etag }))).toBe("E_STORAGE_CONFLICT");
    expect(dec((await d.read("f")).data)).toBe("22");
  });

  test("errors", async () => {
    const { d } = await domain(inlineMax);
    expect(await code(d.read("nope"))).toBe("E_STORAGE_NOT_FOUND");
    expect(await code(d.write("x/y", enc("")))).toBe("E_STORAGE_NOT_FOUND");
    await d.write("x", enc("file"));
    expect(await code(d.write("x/y", enc("")))).toBe("E_STORAGE_NOT_DIR");
    expect(await code(d.mkdir("x"))).toBe("E_STORAGE_EXISTS");
    await d.mkdir("dir");
    expect(await code(d.write("dir", enc("")))).toBe("E_STORAGE_IS_DIR");
    await d.write("dir/f", enc("1"));
    expect(await code(d.remove("dir"))).toBe("E_STORAGE_NOT_EMPTY");
    expect(await code(d.remove(""))).toBe("E_STORAGE_INVALID");
    expect(await code(d.read("../x"))).toBe("E_STORAGE_INVALID");
  });

  test("createParents, recursive remove and usage", async () => {
    const { d } = await domain(inlineMax);
    const before = (await d.info()).usage;
    await d.write("p/q/r.bin", new Uint8Array(1000), { createParents: true });
    expect((await d.info()).usage).toBe(before + 1000 + 3 * 256);
    const m = await d.remove("p", { recursive: true });
    expect(m.changes).toEqual([{ type: "delete", path: "p", kind: "directory" }]);
    expect((await d.info()).usage).toBe(before);
    expect(await code(d.stat("p/q"))).toBe("E_STORAGE_NOT_FOUND");
  });

  test("move files and directories", async () => {
    const { d } = await domain(inlineMax);
    await d.write("src/a.txt", enc("A"), { createParents: true });
    await d.mkdir("dst");
    const m = await d.move("src", "dst/moved");
    expect(m.changes[0]).toMatchObject({ type: "move", path: "dst/moved", oldPath: "src", kind: "directory" });
    expect(dec((await d.read("dst/moved/a.txt")).data)).toBe("A");
    expect(await code(d.move("dst", "dst/moved/inner"))).toBe("E_STORAGE_INVALID");
    await d.write("b.txt", enc("B"));
    expect(await code(d.move("b.txt", "dst/moved/a.txt"))).toBe("E_STORAGE_EXISTS");
    await d.move("b.txt", "dst/moved/a.txt", { overwrite: true });
    expect(dec((await d.read("dst/moved/a.txt")).data)).toBe("B");
    expect(await code(d.stat("b.txt"))).toBe("E_STORAGE_NOT_FOUND");
  });

  test("copy a tree", async () => {
    const { d } = await domain(inlineMax);
    await d.write("t/one", enc("1"), { createParents: true });
    await d.write("t/sub/two", enc("22"), { createParents: true });
    await d.copy("t", "u");
    expect(dec((await d.read("u/sub/two")).data)).toBe("22");
    await d.write("u/one", enc("changed"));
    expect(dec((await d.read("t/one")).data)).toBe("1");
  });

  test("uploads stream and commit atomically", async () => {
    const { d } = await domain(inlineMax);
    await d.write("big", enc("old"));
    const up = await d.upload("big");
    await up.write(enc("new "));
    await up.write(enc("content"));
    expect(dec((await d.read("big")).data)).toBe("old");
    await up.commit();
    expect(dec((await d.read("big")).data)).toBe("new content");
    const ab = await d.upload("big");
    await ab.write(enc("zzz"));
    await ab.abort();
    expect(dec((await d.read("big")).data)).toBe("new content");
  });

  test("random-access handles", async () => {
    const { d } = await domain(inlineMax);
    await d.write("db", enc("0123456789"));
    const h = await d.open("db", "rw");
    await h.write(2, enc("ab"));
    await h.write(12, enc("Z"));
    expect(dec(await h.read(0, 4))).toBe("01ab");
    const closed = await h.close();
    expect(closed.value.size).toBe(13);
    expect(closed.changes[0]!.type).toBe("modify");
    const data = (await d.read("db")).data;
    expect(dec(data.subarray(0, 10))).toBe("01ab456789");
    expect(data[10]).toBe(0);
    const r = await d.open("db", "r");
    expect(dec(await r.read(12, 1))).toBe("Z");
    expect(await code(r.write(0, enc("x")))).toBe("E_STORAGE_DENIED");
    await r.close();
    const created = await d.open("new", "rw", { create: true });
    await created.write(0, enc("hi"));
    await created.close();
    expect(dec((await d.read("new")).data)).toBe("hi");
  });

  test("batch is all or nothing", async () => {
    const { d } = await domain(inlineMax);
    await d.write("keep", enc("k"));
    const ok = await d.batch([
      { op: "mkdir", path: "b" },
      { op: "write", path: "b/1", data: enc("one") },
      { op: "write", path: "b/2", data: new Blob(["two"]) },
      { op: "delete", path: "keep" },
    ]);
    expect(ok.value.map((v) => v?.path ?? null)).toEqual(["b", "b/1", "b/2", null]);
    expect(await code(d.batch([{ op: "write", path: "b/3", data: enc("3") }, { op: "delete", path: "missing" }]))).toBe(
      "E_STORAGE_NOT_FOUND",
    );
    expect(await code(d.stat("b/3"))).toBe("E_STORAGE_NOT_FOUND");
  });

  test("quota", async () => {
    const { d } = await domain(inlineMax);
    const used = (await d.info()).usage;
    await d.setQuota(used + 256 + 100);
    await d.write("a", new Uint8Array(100));
    const e = await d.write("b", new Uint8Array(1)).catch((x) => x);
    expect(e.code).toBe("E_STORAGE_QUOTA");
    expect(e.detail.reason).toBe("domain-quota");
    await d.write("a", new Uint8Array(50));
    expect((await d.info()).usage).toBe(used + 256 + 50);
  });

  test("meta", async () => {
    const { d } = await domain(inlineMax);
    await d.write("m", enc(""), { meta: { schema: "1" } });
    const m = await d.setMeta("m", { schema: "2" }, "application/json");
    expect(m.value.meta).toEqual({ schema: "2" });
    expect((await d.stat("m")).type).toBe("application/json");
  });

  test("list pages", async () => {
    const { d } = await domain(inlineMax);
    for (let i = 0; i < 5; i++) await d.write(`f${i}`, enc(String(i)));
    const p1 = await d.list("", { limit: 2 });
    expect(p1.entries.map((e) => e.name)).toEqual(["f0", "f1"]);
    const p2 = await d.list("", { limit: 2, cursor: p1.cursor! });
    expect(p2.entries.map((e) => e.name)).toEqual(["f2", "f3"]);
    const p3 = await d.list("", { limit: 2, cursor: p2.cursor! });
    expect(p3.entries.map((e) => e.name)).toEqual(["f4"]);
    expect(p3.cursor).toBeUndefined();
  });
});

test.each(["memory", "idb"] as const)("domains (%s)", async (k) => {
  kind = k;
  const b = await make();
  expect(await b.domainInfo("shared:acme/x")).toBeNull();
  const d = await b.openDomain("shared:acme/x", { create: true });
  await d.setAcl({ owner: "acme.crm", readers: [], writers: ["acme.*"] });
  expect((await b.domainInfo("shared:acme/x"))!.acl!.owner).toBe("acme.crm");
  expect((await b.listDomains()).map((x) => x.id)).toEqual(["shared:acme/x"]);
  await d.write("f", new Uint8Array(10));
  await b.deleteDomain("shared:acme/x");
  expect(await b.listDomains()).toEqual([]);
});

test("replaced objects are collected", async () => {
  const b = memoryBackend({ inlineMax: 0, graceMs: 0 });
  const d = await b.openDomain("app:x", { create: true });
  await d.write("f", enc("one"));
  await d.write("f", enc("two"));
  await new Promise((r) => setTimeout(r, 5));
  const content = (b as unknown as { content: { objects: Map<string, unknown> } }).content;
  expect(content.objects.size).toBe(1);
  await d.remove("f");
  await new Promise((r) => setTimeout(r, 5));
  expect(content.objects.size).toBe(0);
});

test("a database keeps its contents where they were first put", async () => {
  const factory = new IDBFactory();
  const b = await idbBackend({ indexedDB: factory });
  await b.close?.();
  const { webObjectBackend } = await import("../src/storage/backends.js");
  await expect(webObjectBackend({ indexedDB: factory })).rejects.toThrow(/IndexedDB/);
});

test.each(["memory", "idb"] as const)("large removals finish in the background (%s)", async (k) => {
  const b = k === "memory" ? memoryBackend({ trashOver: 5, graceMs: 0, inlineMax: 0 }) : await idbBackend({ indexedDB: new IDBFactory(), trashOver: 5, graceMs: 0 });
  const d = await b.openDomain("app:big.tree", { create: true });
  const base = (await d.info()).usage;
  for (let i = 0; i < 30; i++) await d.write(`tree/sub${i % 3}/f${i}`, new Uint8Array(10), { createParents: true });
  await d.write("tree/small/x", new Uint8Array(1), { createParents: true });
  const m = await d.remove("tree/small", { recursive: true });
  expect(m.changes).toEqual([{ type: "delete", path: "tree/small", kind: "directory" }]);
  const r = await d.remove("tree", { recursive: true });
  expect(r.changes).toEqual([{ type: "delete", path: "tree", kind: "directory" }]);
  expect(await code(d.stat("tree"))).toBe("E_STORAGE_NOT_FOUND");
  await d.write("tree", new Uint8Array(2));
  for (let i = 0; i < 50 && (await d.info()).usage !== base + 256 + 2; i++) await new Promise((res) => setTimeout(res, 10));
  expect((await d.info()).usage).toBe(base + 256 + 2);
});

test.each(["memory", "idb"] as const)("concurrent small writes commit in groups (%s)", async (k) => {
  kind = k;
  const b = await make();
  const d = await b.openDomain("app:group.commit", { create: true });
  const meta = (b as unknown as { meta: { write: (...a: unknown[]) => unknown } }).meta;
  let txns = 0;
  const orig = meta.write.bind(meta);
  meta.write = (...a: unknown[]) => {
    txns++;
    return (orig as (...x: unknown[]) => unknown)(...a);
  };
  await d.write("taken", enc("x"));
  txns = 0;
  const results = await Promise.allSettled(
    Array.from({ length: 100 }, (_, i) => (i === 50 ? d.write("taken", enc("y"), { ifNoneMatch: "*" }) : d.write(`f${i}`, enc(String(i))))),
  );
  expect(results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason.code)).toEqual(["E_STORAGE_EXISTS"]);
  expect((await d.list("")).entries.length).toBe(100);
  expect(dec((await d.read("f99")).data)).toBe("99");
  expect(dec((await d.read("taken")).data)).toBe("x");
  // 99 writes in far fewer transactions (a failing group is retried one by one).
  expect(txns).toBeLessThan(80);
  const seqs = new Set(results.filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<{ seq?: number }>).value.seq));
  expect(seqs.size).toBe(99);
});
