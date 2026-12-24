# @graftweb/sqlite

SQLite on Graft app storage (docs/design/03 §3.5.3), with the official `@sqlite.org/sqlite-wasm` build
as a peer dependency.

```js
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { connect } from "@graftweb/app";
import { openDatabase } from "@graftweb/sqlite";

const app = await connect();
const sqlite3 = await sqlite3InitModule();
const db = await openDatabase(sqlite3, (await app.storage.app()).file("data/app.db"));
db.exec("create table if not exists notes(id integer primary key, text)");
db.exec({ sql: "insert into notes(text) values (?)", bind: ["hello"] });
await db.flush();   // the change is in storage
await db.close();
```

The database is kept in memory (loaded whole when it opens; `maxBytes`, 256 MiB by default, 64 MiB on
phones, tablets and devices with at most 4 GiB: `defaultMaxBytes()`) and written
back behind, in order, within `flushMs` (50 ms). A database of up to `snapshotBytes` (16 MiB) when it
opens is written whole and atomically after its syncs; a larger one page by page with its rollback
journal, so storage always holds a prefix of what SQLite wrote. Opening for writing takes the file's
cross-tab write lock; `{ readOnly: true }` opens a snapshot.

Ship `sqlite3.wasm` in the app's package next to the script, or pass `locateFile` to `sqlite3InitModule`.
