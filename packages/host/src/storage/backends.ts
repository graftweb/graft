import type { BackendInfo, StorageBackend } from "./backend.js";
import { MemoryContent } from "./content.js";
import { IdbContent, IdbMetaDb, openDatabase } from "./idb.js";
import { defaultLocks, type LockManagerLike } from "./locks.js";
import { MemoryMetaDb } from "./meta.js";
import { OpfsContent, opfsSupported } from "./opfs.js";
import { TreeBackend } from "./tree.js";

export interface MemoryBackendOptions {
  locks?: LockManagerLike;
  graceMs?: number;
  inlineMax?: number;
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
  return opts;
}

/** Metadata and contents in IndexedDB: where OPFS is missing (docs/design/03 §3.4.2). */
export async function idbBackend(o: IdbBackendOptions = {}): Promise<StorageBackend> {
  const db = await openDatabase(o.indexedDB ?? indexedDB, o.name);
  return new TreeBackend(
    treeOptions(o, { kind: "idb", meta: new IdbMetaDb(db), content: new IdbContent(db), persistent: true, crossContext: true, estimate: browserEstimate }),
  );
}

/** The default web backend: metadata in IndexedDB, contents in OPFS (docs/design/03 §3.4.3). */
export async function webObjectBackend(o: IdbBackendOptions = {}): Promise<StorageBackend> {
  const db = await openDatabase(o.indexedDB ?? indexedDB, o.name);
  return new TreeBackend(
    treeOptions(o, { kind: "web-object", meta: new IdbMetaDb(db), content: new OpfsContent(), persistent: true, crossContext: true, estimate: browserEstimate }),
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
    const probe = await opfsSupported();
    if (probe.opfs && probe.sync) {
      const backend = await webObjectBackend(o);
      return { backend, info: { kind: backend.kind, caps: backend.caps } };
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
