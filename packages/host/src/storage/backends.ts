import type { BackendInfo, StorageBackend } from "./backend.js";
import { MemoryContent, type ContentBackend } from "./content.js";
import { IdbContent, IdbMetaDb, openDatabase } from "./idb.js";
import { defaultLocks, type LockManagerLike } from "./locks.js";
import { MemoryMetaDb } from "./meta.js";
import { OpfsContent, opfsSupported } from "./opfs.js";
import { TreeBackend } from "./tree.js";

export interface MemoryBackendOptions {
  locks?: LockManagerLike;
  graceMs?: number;
  inlineMax?: number;
  /** Removals of more nodes than this finish in the background (1000 by default). */
  trashOver?: number;
}

/** Keeps everything in memory: tests, ephemeral hosts, and the last fallback (docs/design/03 §3.4.2). */
export function memoryBackend(o: MemoryBackendOptions = {}): StorageBackend {
  const opts: ConstructorParameters<typeof TreeBackend>[0] = {
    kind: "memory",
    meta: new MemoryMetaDb(),
    content: new MemoryContent(),
    locks: o.locks ?? defaultLocks(),
    persistent: false,
    crossContext: false,
    graceMs: o.graceMs ?? 0,
  };
  if (o.inlineMax !== undefined) opts.inlineMax = o.inlineMax;
  if (o.trashOver !== undefined) opts.trashOver = o.trashOver;
  return new TreeBackend(opts);
}

export interface IdbBackendOptions extends MemoryBackendOptions {
  indexedDB?: IDBFactory;
  /** Database name; "graft-fs" by default. */
  name?: string;
}

async function browserEstimate() {
  const storage = (globalThis as { navigator?: { storage?: StorageManager } }).navigator?.storage;
  if (!storage?.estimate) return { usage: 0, quota: Number.MAX_SAFE_INTEGER, persisted: false };
  const [e, persisted] = await Promise.all([storage.estimate(), storage.persisted?.() ?? Promise.resolve(false)]);
  return { usage: e.usage ?? 0, quota: e.quota ?? Number.MAX_SAFE_INTEGER, persisted };
}

function treeOptions(o: MemoryBackendOptions, base: Omit<ConstructorParameters<typeof TreeBackend>[0], "locks">) {
  const opts: ConstructorParameters<typeof TreeBackend>[0] = { ...base, locks: o.locks ?? defaultLocks() };
  if (o.graceMs !== undefined) opts.graceMs = o.graceMs;
  if (o.inlineMax !== undefined) opts.inlineMax = o.inlineMax;
  if (o.trashOver !== undefined) opts.trashOver = o.trashOver;
  return opts;
}

/** Where this database keeps file contents: noted once, so a later start never looks for them elsewhere. */
async function contentsAt(db: IDBDatabase, mine?: "opfs" | "idb"): Promise<"opfs" | "idb" | undefined> {
  return new Promise((resolve, reject) => {
    const t = db.transaction("counters", mine ? "readwrite" : "readonly");
    const store = t.objectStore("counters");
    const r = store.get("contents");
    let found: "opfs" | "idb" | undefined;
    r.onsuccess = () => {
      found = r.result as "opfs" | "idb" | undefined;
      if (!found && mine) store.put(mine, "contents");
    };
    t.oncomplete = () => resolve(found ?? mine);
    t.onerror = () => reject(t.error);
  });
}

/** Metadata and contents in IndexedDB: where OPFS is missing (docs/design/03 §3.4.2). */
export async function idbBackend(o: IdbBackendOptions = {}): Promise<StorageBackend> {
  const db = await openDatabase(o.indexedDB ?? indexedDB, o.name);
  const at = await contentsAt(db, "idb");
  if (at === "opfs") {
    db.close();
    throw Object.assign(new Error("this storage keeps its file contents in OPFS: open it with webObjectBackend"), { name: "InvalidStateError" });
  }
  return new TreeBackend(
    treeOptions(o, { kind: "idb", meta: new IdbMetaDb(db), content: new IdbContent(db), persistent: true, crossContext: true, estimate: browserEstimate }),
  );
}

/** The default web backend: metadata in IndexedDB, contents in OPFS (docs/design/03 §3.4.3). */
export async function webObjectBackend(o: IdbBackendOptions = {}): Promise<StorageBackend> {
  const db = await openDatabase(o.indexedDB ?? indexedDB, o.name);
  const at = await contentsAt(db, "opfs");
  if (at === "idb") {
    db.close();
    throw Object.assign(new Error("this storage keeps its file contents in IndexedDB: open it with idbBackend"), { name: "InvalidStateError" });
  }
  return new TreeBackend(
    treeOptions(o, { kind: "web-object", meta: new IdbMetaDb(db), content: new OpfsContent(), persistent: true, crossContext: true, estimate: browserEstimate }),
  );
}

export interface IdbTreeBackendOptions extends IdbBackendOptions {
  /** Where file contents live: a native object store (Tauri), a remote one, ... */
  content: ContentBackend;
  /** Backend kind, as BackendInfo reports it. */
  kind: string;
  persistent?: boolean;
  estimate?: () => Promise<{ usage: number; quota: number; persisted: boolean }>;
}

/**
 * Metadata in IndexedDB, file contents in the given content backend (docs/design/03 §3.4.1): the base of backends
 * that keep contents outside the browser's storage, such as Tauri's. Use a database name of its own.
 */
export async function idbTreeBackend(o: IdbTreeBackendOptions): Promise<StorageBackend> {
  const db = await openDatabase(o.indexedDB ?? indexedDB, o.name);
  return new TreeBackend(
    treeOptions(o, {
      kind: o.kind, meta: new IdbMetaDb(db), content: o.content, persistent: o.persistent ?? true, crossContext: true,
      estimate: o.estimate ?? browserEstimate,
    }),
  );
}

export type BackendSpec = "auto" | "web-object" | "idb" | "memory";

/**
 * Picks the backend by probing (docs/design/03 §3.4.2): OPFS with sync access handles, else
 * IndexedDB alone, else memory (reported as degraded).
 */
export async function detectBackend(spec: BackendSpec = "auto", o: IdbBackendOptions = {}): Promise<{ backend: StorageBackend; info: BackendInfo }> {
  if (spec === "memory") {
    const backend = memoryBackend(o);
    return { backend, info: { kind: backend.kind, caps: backend.caps } };
  }
  if (spec === "web-object" || spec === "auto") {
    // Stay where the data is (docs/design/03 §3.4.2): contents noted in IndexedDB stay there,
    // and contents in OPFS are never replaced by an empty fallback when OPFS refuses for a while.
    let at: "opfs" | "idb" | undefined;
    if (spec === "auto") {
      try {
        const db = await withTimeout(openDatabase(o.indexedDB ?? indexedDB, o.name), 10_000);
        at = await contentsAt(db);
        db.close();
      } catch {
        at = undefined;
      }
    }
    let probe = await opfsSupported();
    for (let i = 0; at === "opfs" && !(probe.opfs && probe.sync) && i < 20; i++) {
      await new Promise((r) => setTimeout(r, 250));
      probe = await opfsSupported();
    }
    if (probe.opfs && probe.sync && at !== "idb") {
      const backend = await webObjectBackend(o);
      return { backend, info: { kind: backend.kind, caps: backend.caps } };
    }
    if (at === "opfs") {
      throw Object.assign(new Error("the storage keeps its files in OPFS, which refused its sync access handles for 5 s: not opened, nothing changed"), {
        name: "InvalidStateError",
      });
    }
    if (spec === "web-object") throw Object.assign(new Error("OPFS with sync access handles is not available here"), { name: "NotSupportedError" });
  }
  try {
    const backend = await withTimeout(idbBackend(o), 10_000);
    return { backend, info: { kind: backend.kind, caps: backend.caps } };
  } catch (e) {
    if (spec === "idb") throw e;
    const backend = memoryBackend(o);
    return {
      backend,
      info: { kind: backend.kind, caps: backend.caps, degraded: `IndexedDB is not available (${(e as Error).message}); nothing is kept` },
    };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
