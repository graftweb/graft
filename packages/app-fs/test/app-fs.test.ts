import { afterEach, expect, test } from "vitest";
import { StorageSession } from "@graftweb/app/storage";
import { memoryBackend } from "@graftweb/host/storage";
import { StorageService } from "@graftweb/host/internal";
import { createFs, FsError } from "../src/index.js";

let service: StorageService | undefined;
afterEach(async () => {
  await service?.close();
});

async function fsFor() {
  service = await StorageService.create({ backend: memoryBackend(), broadcast: null });
  const src = { kind: "app" as const, appId: "fs.app", instanceId: "fs#1" };
  const session = new StorageSession({ connect: () => service!.connect(src) });
  return createFs(await session.app());
}

const codeOf = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof FsError ? e.code : String(e)));

test("files and directories, Node style", async () => {
  const fs = await fsFor();
  expect(await fs.mkdir("/a/b", { recursive: true })).toBe("/a/b");
  await fs.writeFile("/a/b/c.txt", "hello");
  expect(await fs.readFile("/a/b/c.txt", "utf8")).toBe("hello");
  expect(await fs.readFile("a/./b/../b/c.txt", { encoding: "utf8" })).toBe("hello");
  expect(new TextDecoder().decode(await fs.readFile("/a/b/c.txt"))).toBe("hello");
  await fs.appendFile("/a/b/c.txt", " world");
  expect(await fs.readFile("/a/b/c.txt", "utf8")).toBe("hello world");
  expect(await fs.readdir("/a")).toEqual(["b"]);
  const ents = await fs.readdir("/a/b", { withFileTypes: true });
  expect(ents.map((e) => [e.name, e.isFile(), e.isDirectory()])).toEqual([["c.txt", true, false]]);
  const st = await fs.stat("/a/b/c.txt");
  expect(st.isFile()).toBe(true);
  expect(st.size).toBe(11);
  expect(st.mtime).toBeInstanceOf(Date);
  expect((await fs.stat("/")).isDirectory()).toBe(true);
  await fs.rename("/a/b/c.txt", "/a/moved.txt");
  expect(await fs.exists("/a/b/c.txt")).toBe(false);
  await fs.writeFile("/a/other.txt", "x");
  await fs.rename("/a/other.txt", "/a/moved.txt");
  expect(await fs.readFile("/a/moved.txt", "utf8")).toBe("x");
  await fs.copyFile("/a/moved.txt", "/a/copy.txt");
  expect(await codeOf(fs.copyFile("/a/moved.txt", "/a/copy.txt", 1))).toBe("EEXIST");
  await fs.rename("/a/b", "/a/renamed");
  expect(await fs.readdir("/a")).toEqual(["copy.txt", "moved.txt", "renamed"]);
});

test("errors carry Node codes", async () => {
  const fs = await fsFor();
  const e = await fs.readFile("/missing").catch((x) => x);
  expect(e).toBeInstanceOf(FsError);
  expect(e.code).toBe("ENOENT");
  expect(e.syscall).toBe("open");
  expect(e.path).toBe("/missing");
  expect(e.message).toBe("ENOENT: no such file or directory, open '/missing'");
  expect(e.cause.code).toBe("E_STORAGE_NOT_FOUND");
  await fs.mkdir("/d");
  await fs.writeFile("/d/f", "1");
  expect(await codeOf(fs.mkdir("/d"))).toBe("EEXIST");
  expect(await codeOf(fs.rmdir("/d"))).toBe("ENOTEMPTY");
  expect(await codeOf(fs.rm("/d"))).toBe("EISDIR");
  expect(await codeOf(fs.unlink("/d"))).toBe("EISDIR");
  expect(await codeOf(fs.writeFile("/d/f", "2", { flag: "wx" }))).toBe("EEXIST");
  expect(await codeOf(fs.rm("/nope", { force: true }))).toBe("ok");
  await fs.rm("/d", { recursive: true });
  expect(await fs.exists("/d")).toBe(false);
});

test("file handles", async () => {
  const fs = await fsFor();
  const h = await fs.open("/db", "w+");
  await h.write("hello world");
  await h.write("W", 0, undefined, 6);
  const buf = new Uint8Array(11);
  const { bytesRead } = await h.read(buf, 0, 11, 0);
  expect(bytesRead).toBe(11);
  expect(new TextDecoder().decode(buf)).toBe("hello World");
  await h.truncate(5);
  await h.sync();
  expect((await h.stat()).size).toBe(5);
  await h.close();
  expect(await fs.readFile("/db", "utf8")).toBe("hello");
  const a = await fs.open("/db", "a");
  await a.write("!");
  await a.close();
  expect(await fs.readFile("/db", "utf8")).toBe("hello!");
  expect(await codeOf(fs.open("/db", "wx"))).toBe("EEXIST");
  const r = await fs.open("/db");
  expect(await r.readFile("utf8")).toBe("hello!");
  expect(await codeOf(r.write("x"))).toBe("EACCES");
  await r.close();
});
