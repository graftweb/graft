/**
 * SQLite on Graft app storage (docs/design/03 §3.5.3), with the official sqlite-wasm build.
 *
 * sqlite-wasm calls a VFS synchronously, and Graft storage answers over messages: without
 * cross-origin isolation nothing can wait for them inside a VFS call. So the database lives
 * in memory, loaded whole when it opens, and every change is written behind, in order: the
 * writes and truncations of each file between two syncs, the rollback journal before the
 * pages it protects, its deletion after them. What reaches storage is always a prefix of
 * what SQLite asked for, as if the power went at that point, which its journal recovers
 * from. Persistence lags by at most `flushMs`; `await db.flush()` waits for it.
 */
import type { File, FileHandle } from "@graftweb/app/storage";
import { GraftError } from "@graftweb/protocol";

/* The parts of sqlite-wasm used here (typed loosely: it is a peer dependency). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sqlite3 = any;
/** The database object of sqlite-wasm's oo1 API. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type OoDb = any;

export interface OpenOptions {
  /** Most milliseconds between a change and its write to storage (default 50). */
  flushMs?: number;
  /** Largest database kept in memory, in bytes (default 256 MiB; 64 MiB on phones, tablets and small devices, see defaultMaxBytes). */
  maxBytes?: number;
  /** Open a snapshot that cannot be written (no write lock: other tabs may write). */
  readOnly?: boolean;
  /**
   * A database up to this size when it opens is written whole (atomically) after its syncs,
   * many commits at once; a larger one page by page with its journal (default 16 MiB).
   */
  snapshotBytes?: number;
}

export type GraftDatabase = OoDb & {
  /** Resolves once every change made so far is in storage. */
  flush(): Promise<void>;
  /** Closes the database, writes what is left and lets go of the file. */
  close(): Promise<void>;
  /** The storage file. */
  readonly file: File;
};

const DEFAULT_MAX = 256 * 1024 * 1024;
const CONSTRAINED_MAX = 64 * 1024 * 1024;
const DEFAULT_SNAPSHOT = 16 * 1024 * 1024;
const RUN_MAX = 64 * 1024;
const VFS_NAME = "graft";

type Op =
  | { t: "pages"; file: MemFile; runs: Array<{ offset: number; bytes: Uint8Array }>; size: number }
  | { t: "replace"; file: MemFile; bytes: Uint8Array }
  | { t: "delete"; file: MemFile };

/** One file SQLite sees: bytes in memory, and where they go in storage (temporary files go nowhere). */
class MemFile {
  data: Uint8Array = new Uint8Array(0);
  size = 0;
  /** Byte ranges written since the last sync: [start, end). */
  dirty: Array<[number, number]> = [];
  truncated = false;
  constructor(
    readonly name: string,
    readonly conn: Connection | null,
    readonly role: "main" | "journal" | "temp",
  ) {}

  ensure(n: number): void {
    if (n <= this.data.length) return;
    const grown = new Uint8Array(Math.max(n, Math.min(this.data.length * 2, n + 16 * 1024 * 1024)));
    grown.set(this.data.subarray(0, this.size));
    this.data = grown;
  }

  write(offset: number, src: Uint8Array): void {
    this.ensure(offset + src.length);
    if (offset > this.size) this.data.fill(0, this.size, offset);
    this.data.set(src, offset);
    this.size = Math.max(this.size, offset + src.length);
    this.dirty.push([offset, offset + src.length]);
  }

  truncate(n: number): void {
    if (n < this.size) this.truncated = true;
    else this.ensure(n), this.data.fill(0, this.size, n);
    this.size = n;
  }

  /** The dirty ranges merged into runs of at most 64 KiB, with copies of their bytes. */
  takeRuns(): Array<{ offset: number; bytes: Uint8Array }> {
    const ranges = this.dirty.sort((a, b) => a[0] - b[0]);
    this.dirty = [];
    const merged: Array<[number, number]> = [];
    for (const [s, e] of ranges) {
      const last = merged[merged.length - 1];
      if (last && s <= last[1]) last[1] = Math.max(last[1], e);
      else merged.push([s, e]);
    }
    const runs: Array<{ offset: number; bytes: Uint8Array }> = [];
    for (let [s, e] of merged) {
      e = Math.min(e, this.size);
      for (let at = s; at < e; at += RUN_MAX) runs.push({ offset: at, bytes: this.data.slice(at, Math.min(e, at + RUN_MAX)) });
    }
    return runs;
  }
}

/** A database opened on a storage file: its files, its write-behind queue and its lock. */
class Connection {
  readonly queue: Op[] = [];
  running: Promise<void> | null = null;
  error: unknown = null;
  timer: ReturnType<typeof setTimeout> | null = null;
  main!: MemFile;
  journal: MemFile | null = null;
  /** The main file changed since the last whole write (small databases). */
  snapshotDirty = false;
  constructor(
    readonly file: File,
    readonly journalFile: File,
    readonly handle: FileHandle | null,
    readonly flushMs: number,
    readonly maxBytes: number,
    readonly snapshotBytes: number,
  ) {}

  /**
   * Decided when the database opens and kept: a whole write replaces the file's object, so
   * page writes through the handle could not follow one.
   */
  small = true;

  /** What changed since the last sync of f becomes the next operation of the queue. */
  sync(f: MemFile): void {
    if (f.role === "temp" || !this.handle) return;
    // A small database is written whole, atomically, at its syncs: its journal never needs to
    // reach storage, and commits that come faster than the writes coalesce into one.
    if (this.small) {
      if (f.role === "main") {
        this.snapshotDirty = true;
        f.dirty = [];
        f.truncated = false;
        this.kick();
      }
      return;
    }
    if (f.role === "journal") {
      this.queue.push({ t: "replace", file: f, bytes: f.data.slice(0, f.size) });
      f.dirty = [];
      f.truncated = false;
    } else if (f.dirty.length > 0 || f.truncated) {
      this.queue.push({ t: "pages", file: f, runs: f.takeRuns(), size: f.size });
      f.truncated = false;
    }
    this.kick();
  }

  remove(f: MemFile): void {
    if (f.role !== "journal" || !this.handle || this.small) return;
    this.queue.push({ t: "delete", file: f });
    this.kick();
  }

  /** Changes made without a sync (synchronous=OFF) go after flushMs anyway. */
  later(): void {
    if (this.timer || !this.handle) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.main.dirty.length > 0 || this.main.truncated) this.sync(this.main);
    }, this.flushMs);
  }

  kick(): void {
    if (this.running) return;
    this.running = this.drain().finally(() => {
      this.running = null;
      if (this.queue.length > 0) this.kick();
    });
  }

  async drain(): Promise<void> {
    for (;;) {
      if (this.queue.length === 0) {
        if (!this.snapshotDirty) return;
        this.snapshotDirty = false;
        try {
          await this.file.write(this.main.data.slice(0, this.main.size), { transfer: true });
        } catch (e) {
          this.error = e;
          return;
        }
        continue;
      }
      const op = this.queue.shift()!;
      try {
        if (op.t === "pages") {
          for (const run of op.runs) await this.handle!.write(run.offset, run.bytes, { transfer: true });
          if (this.handle!.size !== op.size) await this.handle!.truncate(op.size);
          await this.handle!.flush();
        } else if (op.t === "replace") {
          await this.journalFile.write(op.bytes, { createParents: true, transfer: true });
        } else {
          await this.journalFile.delete().catch((e: { code?: string }) => {
            if (e.code !== "E_STORAGE_NOT_FOUND") throw e;
          });
        }
      } catch (e) {
        // Nothing after a failed write may go: it would no longer be a prefix.
        this.error = e;
        this.queue.length = 0;
        return;
      }
    }
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.main.dirty.length > 0 || this.main.truncated) this.sync(this.main);
    while (this.running || this.snapshotDirty) {
      if (!this.running) this.kick();
      await this.running;
    }
    if (this.error) throw this.error;
  }
}

interface VfsState {
  files: Map<string, MemFile>;
  /** sqlite3_file pointer → open file. */
  open: Map<number, MemFile>;
  pending: Map<string, Connection>;
  lastError: unknown;
  seq: number;
}

const states = new WeakMap<object, VfsState>();

function installVfs(sqlite3: Sqlite3): VfsState {
  const existing = states.get(sqlite3);
  if (existing) return existing;
  const { capi, wasm } = sqlite3;
  const st: VfsState = { files: new Map(), open: new Map(), pending: new Map(), lastError: null, seq: 0 };
  const fail = (e: unknown, rc = capi.SQLITE_IOERR) => {
    st.lastError = e;
    return rc;
  };
  const fileOf = (p: number) => st.open.get(Number(p))!;
  const io = new capi.sqlite3_io_methods();
  io.$iVersion = 1;
  sqlite3.vfs.installVfs({
    io: {
      struct: io,
      methods: {
        xCheckReservedLock: (_p: number, pOut: number) => {
          wasm.poke32(pOut, 0);
          return 0;
        },
        xClose: (p: number) => {
          st.open.delete(Number(p));
          return 0;
        },
        xDeviceCharacteristics: () => 0,
        xFileControl: () => capi.SQLITE_NOTFOUND,
        xFileSize: (p: number, pSz: number) => {
          wasm.poke64(pSz, BigInt(fileOf(p).size));
          return 0;
        },
        xLock: () => 0,
        xUnlock: () => 0,
        xRead: (p: number, pDest: number, n: number, off: bigint | number) => {
          const f = fileOf(p);
          const o = Number(off);
          const heap = wasm.heap8u();
          const dest = Number(pDest);
          const have = Math.max(0, Math.min(n, f.size - o));
          if (have > 0) heap.set(f.data.subarray(o, o + have), dest);
          if (have < n) {
            heap.fill(0, dest + have, dest + n);
            return capi.SQLITE_IOERR_SHORT_READ;
          }
          return 0;
        },
        xSectorSize: () => 4096,
        xSync: (p: number) => {
          const f = fileOf(p);
          if (f.conn?.error) return fail(f.conn.error);
          f.conn?.sync(f);
          return 0;
        },
        xTruncate: (p: number, sz: bigint | number) => {
          const f = fileOf(p);
          f.truncate(Number(sz));
          if (f.role === "main") f.conn?.later();
          return 0;
        },
        xWrite: (p: number, pSrc: number, n: number, off: bigint | number) => {
          const f = fileOf(p);
          const o = Number(off);
          if (f.conn && o + n > f.conn.maxBytes) return fail(new GraftError("E_STORAGE_QUOTA", "the database is larger than maxBytes"), capi.SQLITE_FULL);
          f.write(o, wasm.heap8u().subarray(Number(pSrc), Number(pSrc) + n));
          if (f.role === "main") f.conn?.later();
          return 0;
        },
      },
    },
  });
  const vfs = new capi.sqlite3_vfs();
  const dflt = capi.sqlite3_vfs_find(null);
  const dVfs = dflt ? new capi.sqlite3_vfs(dflt) : null;
  vfs.$iVersion = 2;
  vfs.$szOsFile = capi.sqlite3_file.structInfo.sizeof;
  vfs.$mxPathname = 512;
  vfs.addOnDispose((vfs.$zName = wasm.allocCString(VFS_NAME)));
  if (dVfs) {
    vfs.$xRandomness = dVfs.$xRandomness;
    vfs.$xCurrentTime = dVfs.$xCurrentTime;
    vfs.$xCurrentTimeInt64 = dVfs.$xCurrentTimeInt64;
    dVfs.dispose();
  }
  const methods: Record<string, unknown> = {
    xAccess: (_v: number, zName: number, _flags: number, pOut: number) => {
      const f = st.files.get(wasm.cstrToJs(zName));
      wasm.poke32(pOut, f && f.size > 0 ? 1 : 0);
      return 0;
    },
    xDelete: (_v: number, zName: number) => {
      const name = wasm.cstrToJs(zName);
      const f = st.files.get(name);
      if (f) {
        st.files.delete(name);
        if (f.conn && f.role === "journal") {
          f.conn.journal = null;
          f.conn.remove(f);
        }
      }
      return 0;
    },
    xFullPathname: (_v: number, zName: number, nOut: number, pOut: number) => (wasm.cstrncpy(pOut, zName, nOut) < nOut ? 0 : capi.SQLITE_CANTOPEN),
    xGetLastError: (_v: number, nOut: number, pOut: number) => {
      const e = st.lastError as { message?: string } | null;
      st.lastError = null;
      if (!e) return 0;
      const [msg, n] = wasm.allocCString(String(e.message ?? e), true);
      wasm.cstrncpy(pOut, msg, nOut);
      if (n > nOut) wasm.poke8(Number(pOut) + nOut - 1, 0);
      wasm.dealloc(msg);
      return capi.SQLITE_IOERR;
    },
    xOpen: (_v: number, zName: number, pFile: number, flags: number, pOutFlags: number) => {
      try {
        const name = zName && wasm.peek8(zName) ? wasm.cstrToJs(zName) : `temp-${++st.seq}`;
        let f = st.files.get(name);
        if (!f) {
          if (!(flags & capi.SQLITE_OPEN_CREATE)) return capi.SQLITE_CANTOPEN;
          // A journal of a database opened here goes next to it in storage.
          const owner = [...st.pending.entries()].find(([db]) => name === db + "-journal")?.[1] ?? null;
          f = new MemFile(name, owner, owner && flags & capi.SQLITE_OPEN_MAIN_JOURNAL ? "journal" : "temp");
          if (f.role === "journal" && owner) owner.journal = f;
          st.files.set(name, f);
        }
        st.open.set(Number(pFile), f);
        const s = new capi.sqlite3_file(pFile);
        s.$pMethods = io.pointer;
        s.dispose();
        wasm.poke32(pOutFlags, flags);
        return 0;
      } catch (e) {
        return fail(e, capi.SQLITE_CANTOPEN);
      }
    },
    xSleep: () => 0,
  };
  sqlite3.vfs.installVfs({ vfs: { struct: vfs, methods } });
  states.set(sqlite3, st);
  return st;
}

/** The parts of `navigator` that defaultMaxBytes reads. */
export interface NavigatorLike {
  userAgent?: string;
  maxTouchPoints?: number;
  deviceMemory?: number;
  userAgentData?: { mobile?: boolean };
}

/**
 * The default maxBytes: 64 MiB on a phone or tablet, or with at most 4 GiB of memory (navigator.deviceMemory,
 * Chromium only), and 256 MiB elsewhere. The database stays in the app's memory, and on mobile browsers the
 * app's frame often shares a process with the host and the other apps, which the system kills when memory
 * runs short (docs/design/03 §3.5.3).
 */
export function defaultMaxBytes(nav: NavigatorLike | undefined = globalThis.navigator as NavigatorLike | undefined): number {
  if (!nav) return DEFAULT_MAX;
  if (typeof nav.deviceMemory === "number") return nav.deviceMemory <= 4 ? CONSTRAINED_MAX : DEFAULT_MAX;
  const ua = nav.userAgent ?? "";
  // iPadOS reports a Mac; a touch screen tells them apart.
  const mobile = nav.userAgentData?.mobile === true || /Android|iPhone|iPad|iPod|Mobile/.test(ua) || (/Macintosh/.test(ua) && (nav.maxTouchPoints ?? 0) > 1);
  return mobile ? CONSTRAINED_MAX : DEFAULT_MAX;
}

/**
 * Opens (creating it if needed) a SQLite database on a storage file. The whole file is
 * loaded into memory; writes go back behind, in order (see the module's comment).
 * Unless `readOnly`, the file stays open for writing: another tab gets E_STORAGE_BUSY.
 */
export async function openDatabase(sqlite3: Sqlite3, file: File, options: OpenOptions = {}): Promise<GraftDatabase> {
  const st = installVfs(sqlite3);
  const maxBytes = options.maxBytes ?? defaultMaxBytes();
  const journalFile = file.parent()!.file(file.name + "-journal");
  const info = await file.stat().catch((e: { code?: string }) => {
    if (e.code === "E_STORAGE_NOT_FOUND") return null;
    throw e;
  });
  if (info && info.size > maxBytes) {
    throw new GraftError("E_STORAGE_UNSUPPORTED", `the database is ${info.size} bytes, more than maxBytes (${maxBytes}): it is kept in memory`, {
      detail: { size: info.size, maxBytes },
      hint: "raise maxBytes, or split the data over several databases",
    });
  }
  let handle: FileHandle | null = null;
  if (!options.readOnly) {
    if (!info) await file.write(new Uint8Array(0), { createParents: true, ifNoneMatch: "*" }).catch(() => undefined);
    handle = await file.open({ mode: "rw", create: true, ifAvailable: true });
  }
  const conn = new Connection(file, journalFile, handle, options.flushMs ?? 50, maxBytes, options.snapshotBytes ?? DEFAULT_SNAPSHOT);
  const name = `/${file.domain}/${file.path}#${++st.seq}`;
  const main = new MemFile(name, conn, "main");
  conn.main = main;
  const bytes = info && info.size > 0 ? await file.bytes() : new Uint8Array(0);
  main.data = bytes;
  main.size = bytes.length;
  const snapshotBytes = options.snapshotBytes ?? DEFAULT_SNAPSHOT;
  conn.small = snapshotBytes > 0 && bytes.length <= snapshotBytes;
  st.files.set(name, main);
  // A journal left by a crash is hot: SQLite rolls the database back from it when it opens.
  const hot = await journalFile.bytes().catch(() => null);
  if (hot && hot.length > 0) {
    const j = new MemFile(name + "-journal", conn, "journal");
    j.data = hot;
    j.size = hot.length;
    conn.journal = j;
    st.files.set(j.name, j);
  }
  st.pending.set(name, conn);
  let db: OoDb;
  try {
    db = new sqlite3.oo1.DB({ filename: name, flags: options.readOnly ? "r" : "c", vfs: VFS_NAME });
  } catch (e) {
    st.pending.delete(name);
    st.files.delete(name);
    await handle?.close().catch(() => undefined);
    throw e;
  }
  const closeDb = db.close.bind(db);
  let closing: Promise<void> | null = null;
  return Object.assign(db, {
    file,
    flush: () => conn.flush(),
    close: () =>
      (closing ??= (async () => {
        closeDb();
        try {
          await conn.flush();
        } finally {
          st.pending.delete(name);
          st.files.delete(name);
          if (conn.journal) st.files.delete(conn.journal.name);
          await handle?.close().catch(() => undefined);
        }
      })()),
  }) as GraftDatabase;
}
