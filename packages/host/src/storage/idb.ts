import type { DomainId } from "@graftweb/protocol";
import type { BaseChange } from "./backend.js";
import type { ContentBackend, ContentWriter, RandomFile } from "./content.js";
import type { DomainRow, JournalRow, MetaDb, MetaTxn, NodeRow, ObjectRow } from "./meta.js";

/** The IndexedDB database of the storage (docs/design/03 §3.4.4). */
export const DB_NAME = "graft-fs";
const DB_VERSION = 1;
const META_STORES = ["domains", "nodes", "inline", "objects", "journal", "counters"] as const;
export const CHUNK_SIZE = 256 * 1024;
const FLUSH_BYTES = 1024 * 1024;

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export function openDatabase(factory: IDBFactory = indexedDB, name = DB_NAME): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = factory.open(name, DB_VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      db.createObjectStore("domains", { keyPath: "id" });
      const nodes = db.createObjectStore("nodes", { keyPath: ["d", "n"] });
      nodes.createIndex("byParent", ["d", "parent", "name"], { unique: true });
      db.createObjectStore("inline");
      const objects = db.createObjectStore("objects", { keyPath: "id" });
      objects.createIndex("byState", "state");
      db.createObjectStore("journal", { keyPath: "seq" });
      db.createObjectStore("counters");
      db.createObjectStore("chunks");
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new DOMException("the storage database is blocked by another tab", "InvalidStateError"));
  });
}

export class IdbMetaDb implements MetaDb {
  constructor(readonly db: IDBDatabase) {}

  read<T>(fn: (tx: MetaTxn) => Promise<T>): Promise<T> {
    return this.#run("readonly", fn);
  }

  write<T>(fn: (tx: MetaTxn) => Promise<T>): Promise<T> {
    return this.#run("readwrite", fn);
  }

  close(): void {
    this.db.close();
  }

  async #run<T>(mode: IDBTransactionMode, fn: (tx: MetaTxn) => Promise<T>): Promise<T> {
    const t = this.db.transaction(META_STORES as unknown as string[], mode);
    const done = new Promise<void>((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onabort = () => reject(t.error ?? new DOMException("transaction aborted", "AbortError"));
      t.onerror = () => undefined;
    });
    let result: T;
    try {
      result = await fn(new IdbTxn(t));
    } catch (e) {
      try {
        t.abort();
      } catch {
        // already finished
      }
      await done.catch(() => undefined);
      throw e;
    }
    await done;
    return result;
  }
}

class IdbTxn implements MetaTxn {
  readonly #s: (name: string) => IDBObjectStore;
  constructor(t: IDBTransaction) {
    this.#s = (name) => t.objectStore(name);
  }

  getDomain(id: DomainId) {
    return req(this.#s("domains").get(id) as IDBRequest<DomainRow | undefined>);
  }
  putDomain(row: DomainRow) {
    this.#s("domains").put(row);
  }
  deleteDomain(id: DomainId) {
    this.#s("domains").delete(id);
  }
  listDomains() {
    return req(this.#s("domains").getAll() as IDBRequest<DomainRow[]>);
  }
  async nextDomainNo() {
    const store = this.#s("counters");
    const cur = ((await req(store.get("domainNo"))) as number | undefined) ?? 0;
    store.put(cur + 1, "domainNo");
    return cur + 1;
  }

  getNode(d: number, n: number) {
    return req(this.#s("nodes").get([d, n]) as IDBRequest<NodeRow | undefined>);
  }
  getChild(d: number, parent: number, name: string) {
    return req(this.#s("nodes").index("byParent").get([d, parent, name]) as IDBRequest<NodeRow | undefined>);
  }
  listChildren(d: number, parent: number, after?: string, limit?: number) {
    const range = IDBKeyRange.bound([d, parent, after ?? ""], [d, parent, []], after !== undefined, false);
    return req(this.#s("nodes").index("byParent").getAll(range, limit) as IDBRequest<NodeRow[]>);
  }
  putNode(row: NodeRow) {
    this.#s("nodes").put(row);
  }
  deleteNode(d: number, n: number) {
    this.#s("nodes").delete([d, n]);
  }

  getInline(id: string) {
    return req(this.#s("inline").get(id) as IDBRequest<Uint8Array | undefined>);
  }
  putInline(id: string, data: Uint8Array) {
    this.#s("inline").put(data, id);
  }
  deleteInline(id: string) {
    this.#s("inline").delete(id);
  }

  getObject(id: string) {
    return req(this.#s("objects").get(id) as IDBRequest<ObjectRow | undefined>);
  }
  putObject(row: ObjectRow) {
    this.#s("objects").put(row);
  }
  deleteObject(id: string) {
    this.#s("objects").delete(id);
  }
  objectsIn(state: ObjectRow["state"]) {
    return req(this.#s("objects").index("byState").getAll(state) as IDBRequest<ObjectRow[]>);
  }

  async appendJournal(domain: DomainId, changes: BaseChange[]) {
    const counters = this.#s("counters");
    const seq = (((await req(counters.get("seq"))) as number | undefined) ?? 0) + 1;
    counters.put(seq, "seq");
    const row: JournalRow = { seq, at: Date.now(), domain, changes };
    this.#s("journal").put(row);
    return seq;
  }
  journalSince(seq: number) {
    return req(this.#s("journal").getAll(IDBKeyRange.lowerBound(seq, true)) as IDBRequest<JournalRow[]>);
  }
  trimJournal(keepFrom: number) {
    if (keepFrom > 0) this.#s("journal").delete(IDBKeyRange.upperBound(keepFrom, true));
  }
}

/**
 * File contents in IndexedDB, in 256 KiB chunks keyed [id, index]; [id, -1] holds the size.
 * Used where OPFS is missing (docs/design/03 §3.4.2).
 */
export class IdbContent implements ContentBackend {
  readonly kind = "idb";
  readonly nativeBlob = false;
  constructor(readonly db: IDBDatabase) {}

  async #tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => Promise<T>): Promise<T> {
    const t = this.db.transaction("chunks", mode);
    const done = new Promise<void>((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onabort = () => reject(t.error ?? new DOMException("transaction aborted", "AbortError"));
    });
    const r = await fn(t.objectStore("chunks"));
    await done;
    return r;
  }

  async create(id: string): Promise<ContentWriter> {
    let size = 0;
    let index = 0;
    let pending = new Uint8Array(0);
    const flushFull = async (final: boolean) => {
      const puts: Array<[number, Uint8Array]> = [];
      let at = 0;
      while (pending.length - at >= CHUNK_SIZE || (final && at < pending.length)) {
        puts.push([index++, pending.slice(at, at + CHUNK_SIZE)]);
        at += CHUNK_SIZE;
      }
      pending = pending.slice(at);
      if (puts.length === 0 && !final) return;
      await this.#tx("readwrite", async (s) => {
        for (const [i, c] of puts) s.put(c, [id, i]);
        if (final) s.put(size, [id, -1]);
      });
    };
    return {
      id,
      write: async (chunk) => {
        const next = new Uint8Array(pending.length + chunk.length);
        next.set(pending);
        next.set(chunk, pending.length);
        pending = next;
        size += chunk.length;
        // 1 MiB a transaction: each 256 KiB chunk in a transaction of its own bounds writes; much larger
        // transactions made later reads slower in Chromium (docs/design/03 §3.11).
        if (pending.length >= FLUSH_BYTES) await flushFull(false);
      },
      close: async () => {
        await flushFull(true);
        return size;
      },
      abort: async () => {
        await this.remove(id);
      },
    };
  }

  size(id: string): Promise<number> {
    return this.#tx("readonly", async (s) => {
      const v = (await req(s.get([id, -1]))) as number | undefined;
      if (v === undefined) throw Object.assign(new Error(`object ${id} not found`), { name: "NotFoundError" });
      return v;
    });
  }

  read(id: string, offset: number, length: number): Promise<Uint8Array> {
    return this.#tx("readonly", async (s) => {
      const size = (await req(s.get([id, -1]))) as number | undefined;
      if (size === undefined) throw Object.assign(new Error(`object ${id} not found`), { name: "NotFoundError" });
      const end = Math.min(size, offset + length);
      if (end <= offset) return new Uint8Array(0);
      const out = new Uint8Array(end - offset);
      const first = Math.floor(offset / CHUNK_SIZE);
      const last = Math.floor((end - 1) / CHUNK_SIZE);
      const parts = (await req(s.getAll(IDBKeyRange.bound([id, first], [id, last])))) as Uint8Array[];
      // Sparse chunks (never written by a random-access write) read as zeros.
      const keys = (await req(s.getAllKeys(IDBKeyRange.bound([id, first], [id, last])))) as Array<[string, number]>;
      keys.forEach(([, i], k) => {
        const chunk = parts[k]!;
        const start = i * CHUNK_SIZE;
        const from = Math.max(offset, start);
        const to = Math.min(end, start + chunk.length);
        if (to > from) out.set(chunk.subarray(from - start, to - start), from - offset);
      });
      return out;
    });
  }

  async blob(id: string, type?: string): Promise<Blob> {
    const size = await this.size(id);
    const parts: BlobPart[] = [];
    for (let at = 0; at < size; at += 16 * CHUNK_SIZE) parts.push((await this.read(id, at, 16 * CHUNK_SIZE)) as Uint8Array<ArrayBuffer>);
    return new Blob(parts, type ? { type } : {});
  }

  async open(id: string, _mode: "r" | "rw"): Promise<RandomFile> {
    let size = await this.size(id).catch(() => 0);
    return {
      size: async () => size,
      read: (offset, length) => this.read(id, offset, length),
      write: async (offset, data) => {
        await this.#tx("readwrite", async (s) => {
          let at = 0;
          while (at < data.length) {
            const pos = offset + at;
            const i = Math.floor(pos / CHUNK_SIZE);
            const within = pos - i * CHUNK_SIZE;
            const take = Math.min(CHUNK_SIZE - within, data.length - at);
            const old = ((await req(s.get([id, i]))) as Uint8Array | undefined) ?? new Uint8Array(0);
            const chunk = new Uint8Array(Math.max(old.length, within + take));
            chunk.set(old);
            chunk.set(data.subarray(at, at + take), within);
            s.put(chunk, [id, i]);
            at += take;
          }
          size = Math.max(size, offset + data.length);
          s.put(size, [id, -1]);
        });
        return data.length;
      },
      truncate: async (to) => {
        await this.#tx("readwrite", async (s) => {
          if (to < size) {
            const i = Math.floor(to / CHUNK_SIZE);
            const within = to - i * CHUNK_SIZE;
            s.delete(IDBKeyRange.bound([id, within === 0 ? i : i + 1], [id, Number.MAX_SAFE_INTEGER]));
            if (within > 0) {
              const old = (await req(s.get([id, i]))) as Uint8Array | undefined;
              if (old && old.length > within) s.put(old.slice(0, within), [id, i]);
            }
          }
          size = to;
          s.put(size, [id, -1]);
        });
      },
      flush: async () => {},
      close: async () => {},
    };
  }

  remove(id: string): Promise<void> {
    return this.#tx("readwrite", async (s) => {
      s.delete(IDBKeyRange.bound([id, -1], [id, Number.MAX_SAFE_INTEGER]));
    });
  }
}
