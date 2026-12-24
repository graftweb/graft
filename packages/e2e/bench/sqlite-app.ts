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
// Crash injection (tests/sqlite.spec.ts): transactions commit one after another until the host
// terminates the instance or closes the tab; then sql.check reopens the database.
const progress = { committed: -1, flushed: -1, error: null as string | null };
app.expose(
  "sql.churn",
  async ({ name, snapshotBytes, rowsPerTx = 500 }: { name: string; snapshotBytes?: number; rowsPerTx?: number }) => {
    const db = await openDatabase(sqlite3, root.file("data/" + name), snapshotBytes === undefined ? {} : { snapshotBytes });
    db.exec("create table if not exists t(tx integer, i integer, pad text); create table if not exists meta(k text primary key, v integer)");
    let tx = Number(db.selectValue("select coalesce(max(tx), -1) from t")) + 1;
    const stmt = db.prepare("insert into t(tx, i, pad) values (?, ?, ?)");
    const commit = () => {
      db.exec("begin");
      for (let i = 0; i < rowsPerTx; i++) stmt.bind([tx, i, "p".repeat(100 + (i % 50))]).stepReset();
      // Rewrites pages all over the file: a commit that lands half-written would show.
      db.exec({ sql: "update t set i = i + 1 where tx = ? and i % 7 = 0", bind: [Math.floor(tx / 2)] });
      db.exec({ sql: "insert into meta(k, v) values ('tx', ?) on conflict(k) do update set v = excluded.v", bind: [tx] });
      db.exec("commit");
      progress.committed = tx++;
    };
    commit();
    await db.flush();
    progress.flushed = progress.committed;
    const first = { ...progress };
    void (async () => {
      try {
        for (;;) {
          commit();
          // Every few commits, wait for storage: what was flushed must survive the crash.
          if (tx % 4 === 0) {
            const c = progress.committed;
            await db.flush();
            progress.flushed = c;
          } else await new Promise((r) => setTimeout(r, 0));
        }
      } catch (e) {
        progress.error = String(e);
      }
    })();
    return first;
  },
  { allow: "*" },
);
app.expose("sql.progress", () => ({ ...progress }), { allow: "*" });
app.expose(
  "sql.check",
  async ({ name, snapshotBytes, rowsPerTx = 500 }: { name: string; snapshotBytes?: number; rowsPerTx?: number }) => {
    // A journal left behind: the crash came in the middle of a commit, which SQLite rolls back.
    const hotJournal = ((await root.file("data/" + name + "-journal").stat().catch(() => null))?.size ?? 0) > 0;
    const db = await openDatabase(sqlite3, root.file("data/" + name), snapshotBytes === undefined ? {} : { snapshotBytes });
    try {
      const integrity = db.selectValue("pragma integrity_check");
      db.exec("create table if not exists t(tx integer, i integer, pad text); create table if not exists meta(k text primary key, v integer)");
      const groups = db.selectArrays("select tx, count(*) from t group by tx order by tx") as Array<[number, number]>;
      const meta = db.selectValue("select v from meta where k = 'tx'");
      // Every transaction there whole, none missing in between, and meta written by the last one.
      const broken = groups.filter(([tx, n], i) => tx !== i || n !== rowsPerTx).slice(0, 5);
      return { hotJournal, integrity, txs: groups.length, maxTx: groups.length ? groups[groups.length - 1]![0] : -1, meta, broken };
    } finally {
      await db.close();
    }
  },
  { allow: "*" },
);
app.ready();
