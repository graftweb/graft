import { afterEach, expect, test } from "vitest";
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { StorageSession, type File } from "@graftweb/app/storage";
import { memoryBackend } from "@graftweb/host/storage";
import { StorageService } from "@graftweb/host/internal";
import { defaultMaxBytes, openDatabase } from "../src/index.js";

let service: StorageService | undefined;
afterEach(async () => {
  await service?.close();
});

const sqlite3Promise = (sqlite3InitModule as unknown as (o?: object) => Promise<unknown>)({ print: () => undefined, printErr: () => undefined });

async function rootFor(svc: StorageService, instance = "s#1") {
  const session = new StorageSession({ connect: () => svc.connect({ kind: "app", appId: "sql.app", instanceId: instance }) });
  return session.app();
}

test.each([["whole writes", undefined], ["page writes", 0]] as const)("create, write, close, open again, query (%s)", async (_m, snapshotBytes) => {
  const sqlite3 = await sqlite3Promise;
  service = await StorageService.create({ backend: memoryBackend(), broadcast: null });
  const root = await rootFor(service);
  const file = root.file("data/app.db");
  const opts = snapshotBytes === undefined ? {} : { snapshotBytes };
  const db = await openDatabase(sqlite3, file, opts);
  db.exec("create table t(id integer primary key, name text, n integer)");
  db.exec("begin");
  const stmt = db.prepare("insert into t(name, n) values (?, ?)");
  for (let i = 0; i < 2000; i++) stmt.bind([`row ${i}`, i]).stepReset();
  stmt.finalize();
  db.exec("commit");
  await db.flush();
  expect((await file.stat()).size).toBeGreaterThan(4096);
  await db.close();
  expect(await root.file("data/app.db-journal").exists()).toBe(false);

  const again = await openDatabase(sqlite3, file, opts);
  expect(again.selectValue("select count(*) from t")).toBe(2000);
  expect(again.selectValue("select sum(n) from t")).toBe((1999 * 2000) / 2);
  for (let i = 1; i <= 10; i++) again.exec({ sql: "update t set n = n + 1 where id = ?", bind: [i] });
  await again.close();
  expect(await root.file("data/app.db-journal").exists()).toBe(false);
  const ro = await openDatabase(sqlite3, file, { readOnly: true });
  expect(ro.selectValue("select sum(n) from t")).toBe((1999 * 2000) / 2 + 10);
  expect(() => ro.exec("delete from t")).toThrow();
  await ro.close();
});

test("one writer per file; size limit", async () => {
  const sqlite3 = await sqlite3Promise;
  service = await StorageService.create({ backend: memoryBackend(), broadcast: null });
  const a = await rootFor(service, "a");
  const b = await rootFor(service, "b");
  const db = await openDatabase(sqlite3, a.file("x.db"));
  db.exec("create table k(v)");
  await expect(openDatabase(sqlite3, b.file("x.db"))).rejects.toMatchObject({ code: "E_STORAGE_BUSY" });
  await db.close();
  const big = b.file("big.db");
  await big.write(new Uint8Array(70_000));
  await expect(openDatabase(sqlite3, big, { maxBytes: 65_536 })).rejects.toMatchObject({ code: "E_STORAGE_UNSUPPORTED" });
  const small = await openDatabase(sqlite3, b.file("small.db"), { maxBytes: 64 * 1024 });
  small.exec("create table blob_t(b)");
  expect(() => small.exec("insert into blob_t values (zeroblob(200000))")).toThrow();
  await small.close();
});

test("a database whose stored pages are older than its journal file opens consistently", async () => {
  const sqlite3 = await sqlite3Promise;
  service = await StorageService.create({ backend: memoryBackend(), broadcast: null });
  const root = await rootFor(service);
  const file = root.file("c.db");
  const db = await openDatabase(sqlite3, file, { snapshotBytes: 0 });
  db.exec("create table t(v); insert into t values (1)");
  await db.close();
  // The stored pages go back to before an update while its (persisted, no longer hot) journal
  // stays: the database opens and reads the stored pages.
  const before = await file.bytes();
  const db2 = await openDatabase(sqlite3, file, { snapshotBytes: 0 });
  db2.exec("pragma journal_mode = persist; update t set v = 2");
  await db2.close();
  const journal = await root.file("c.db-journal").bytes();
  expect(journal.length).toBeGreaterThan(0);
  await file.write(before);
  const db3 = await openDatabase(sqlite3, file, { snapshotBytes: 0 });
  expect(db3.selectValue("select v from t")).toBe(1);
  await db3.close();
});

test("the default size limit is lower on phones, tablets and small devices", () => {
  const MiB = 1024 * 1024;
  const chrome = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  expect(defaultMaxBytes(undefined)).toBe(256 * MiB);
  expect(defaultMaxBytes({ userAgent: chrome, deviceMemory: 8 })).toBe(256 * MiB);
  expect(defaultMaxBytes({ userAgent: chrome, deviceMemory: 4 })).toBe(64 * MiB);
  expect(defaultMaxBytes({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" })).toBe(64 * MiB);
  // iPadOS: a Mac with a touch screen.
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
  expect(defaultMaxBytes({ userAgent: mac, maxTouchPoints: 5 })).toBe(64 * MiB);
  expect(defaultMaxBytes({ userAgent: mac, maxTouchPoints: 0 })).toBe(256 * MiB);
  expect(defaultMaxBytes({ userAgent: "Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0" })).toBe(64 * MiB);
});
