// An app with SQLite on Graft storage (tests/sqlite.spec.ts).
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { connect } from "@graftweb/app";
import { openDatabase } from "@graftweb/sqlite";

const app = await connect();
const t0 = performance.now();
const sqlite3 = await (sqlite3InitModule as unknown as (o?: object) => Promise<any>)({ locateFile: () => "/sqlite3.wasm", print: () => undefined, printErr: () => undefined });
const initMs = performance.now() - t0;
const root = (await app.storage.app()) as import("@graftweb/app").Directory;
const r = (x: number) => Math.round(x * 10) / 10;

app.expose(
  "sql.fill",
  // One options argument: a method's last argument is its call context.
  async ({ rows, name = "app.db", snapshotBytes }: { rows: number; name?: string; snapshotBytes?: number }) => {
    const opts = snapshotBytes === undefined ? {} : { snapshotBytes };
    let t = performance.now();
    const db = await openDatabase(sqlite3, root.file("data/" + name), opts);
    const openMs = performance.now() - t;
    t = performance.now();
    db.exec("create table if not exists items(id integer primary key, name text, qty integer, note text)");
    db.exec("begin");
    const stmt = db.prepare("insert into items(name, qty, note) values (?, ?, ?)");
    for (let i = 0; i < rows; i++) stmt.bind(["item " + i, i % 100, "x".repeat(40)]).stepReset();
    stmt.finalize();
    db.exec("commit");
    const insertMs = performance.now() - t;
    t = performance.now();
    await db.flush();
    const flushMs = performance.now() - t;
    t = performance.now();
    for (let i = 0; i < 100; i++) db.exec({ sql: "update items set qty = qty + 1 where id = ?", bind: [i + 1] });
    const smallTxMs = (performance.now() - t) / 100;
    t = performance.now();
    await db.close();
    const closeMs = performance.now() - t;
    return { initMs: r(initMs), openMs: r(openMs), insertMs: r(insertMs), flushMs: r(flushMs), smallTxMsEach: r(smallTxMs), closeMs: r(closeMs), bytes: (await root.file("data/" + name).stat()).size };
  },
  { allow: "*" },
);
app.expose(
  "sql.query",
  async ({ name = "app.db", snapshotBytes }: { name?: string; snapshotBytes?: number } = {}) => {
    const opts = snapshotBytes === undefined ? {} : { snapshotBytes };
    let t = performance.now();
    const db = await openDatabase(sqlite3, root.file("data/" + name), opts);
    const openMs = performance.now() - t;
    t = performance.now();
    const count = db.selectValue("select count(*) from items");
    const sum = db.selectValue("select sum(qty) from items");
    const top = db.selectValue("select name from items where qty = 99 order by id limit 1");
    const queryMs = performance.now() - t;
    await db.close();
    return { initMs: r(initMs), openMs: r(openMs), queryMs: r(queryMs), count, sum, top };
  },
  { allow: "*" },
);
app.ready();
