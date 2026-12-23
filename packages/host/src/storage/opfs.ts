import type { ContentBackend, ContentWriter, RandomFile } from "./content.js";

interface StealableLocks {
  request(name: string, options: { mode?: "exclusive" | "shared"; steal?: boolean }, cb: () => Promise<void>): Promise<void>;
}

function webLocks(): StealableLocks | undefined {
  return (globalThis as { navigator?: { locks?: StealableLocks } }).navigator?.locks;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const WRITE_BATCH = 4 * 1024 * 1024;

interface SyncHandle {
  readonly mode?: string;
  read(buffer: Uint8Array, options?: { at?: number }): number;
  write(buffer: Uint8Array, options?: { at?: number }): number;
  truncate(size: number): void;
  getSize(): number;
  flush(): void;
  close(): void;
}

interface Writable {
  write(data: Uint8Array | { type: "write"; position: number; data: Uint8Array }): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

interface FileHandleLike {
  getFile(): Promise<File>;
  createWritable?(options?: { keepExistingData?: boolean }): Promise<Writable>;
  createSyncAccessHandle?(options?: { mode?: string }): Promise<SyncHandle>;
}

interface DirHandleLike {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
  removeEntry(name: string): Promise<void>;
  keys?(): AsyncIterable<string>;
}

/** Whether this context can use OPFS sync access handles (dedicated workers only). */
export async function opfsSupported(): Promise<{ opfs: boolean; sync: boolean; writable: boolean }> {
  const storage = (globalThis as { navigator?: { storage?: { getDirectory?: () => Promise<unknown> } } }).navigator?.storage;
  if (!storage?.getDirectory) return { opfs: false, sync: false, writable: false };
  try {
    const root = (await storage.getDirectory()) as DirHandleLike;
    const probe = await root.getFileHandle(".graft-probe", { create: true });
    const writable = typeof probe.createWritable === "function";
    let sync = false;
    if (typeof probe.createSyncAccessHandle === "function") {
      try {
        const h = await probe.createSyncAccessHandle();
        h.close();
        sync = true;
      } catch {
        sync = false;
      }
    }
    await root.removeEntry(".graft-probe").catch(() => undefined);
    return { opfs: true, sync, writable };
  } catch {
    return { opfs: false, sync: false, writable: false };
  }
}

const notFound = (id: string) => Object.assign(new Error(`object ${id} not found`), { name: "NotFoundError" });

/**
 * File contents as OPFS files, graft/objects/<hh>/<id> (docs/design/03 §3.4.4). New objects
 * are written with createWritable where it exists (WebKit charges those by size), random
 * access goes through sync access handles in the storage worker.
 */
export class OpfsContent implements ContentBackend {
  readonly kind = "opfs";
  readonly nativeBlob = true;
  readonly #root: Promise<DirHandleLike>;
  readonly #dirs = new Map<string, Promise<DirHandleLike>>();
  readonly #locks: StealableLocks | undefined;
  /** Whether read-only sync access handles exist here (Chromium 121+); unknown until tried. */
  #readOnlySah: boolean | undefined;

  constructor(root?: DirHandleLike, locks: StealableLocks | undefined = webLocks()) {
    this.#locks = locks;
    this.#root = root
      ? Promise.resolve(root)
      : (async () => {
          const top = (await (navigator.storage as unknown as { getDirectory(): Promise<DirHandleLike> }).getDirectory()) as DirHandleLike;
          const graft = await top.getDirectoryHandle("graft", { create: true });
          return graft.getDirectoryHandle("objects", { create: true });
        })();
  }

  #dir(id: string, create: boolean): Promise<DirHandleLike> {
    const key = id.slice(0, 2);
    let d = this.#dirs.get(key);
    if (!d) {
      d = this.#root.then((r) => r.getDirectoryHandle(key, { create: true }));
      this.#dirs.set(key, d);
      d.catch(() => this.#dirs.delete(key));
    }
    void create;
    return d;
  }

  async #file(id: string, create = false): Promise<FileHandleLike> {
    try {
      return await (await this.#dir(id, create)).getFileHandle(id, { create });
    } catch (e) {
      if ((e as { name?: string }).name === "NotFoundError" || (e as { name?: string }).name === "TypeError") throw notFound(id);
      throw e;
    }
  }

  async create(id: string): Promise<ContentWriter> {
    const fh = await this.#file(id, true);
    let size = 0;
    if (typeof fh.createWritable === "function") {
      const w = await fh.createWritable();
      // Each write is a call into the browser process: hand it a few MiB at a time.
      let buf: Uint8Array[] = [];
      let buffered = 0;
      const flush = async () => {
        if (buffered === 0) return;
        const parts = buf;
        buf = [];
        const all = new Uint8Array(buffered);
        let at = 0;
        for (const p of parts) {
          all.set(p, at);
          at += p.length;
        }
        buffered = 0;
        await w.write(all);
      };
      return {
        id,
        write: async (chunk) => {
          buf.push(chunk);
          buffered += chunk.length;
          size += chunk.length;
          if (buffered >= WRITE_BATCH) await flush();
        },
        close: async () => {
          await flush();
          await w.close();
          return size;
        },
        abort: async () => {
          await w.abort().catch(() => undefined);
        },
      };
    }
    // iOS 18 and older Safari: no createWritable; the worker writes through a sync handle.
    const h = await fh.createSyncAccessHandle!();
    return {
      id,
      write: async (chunk) => {
        h.write(chunk, { at: size });
        size += chunk.length;
      },
      close: async () => {
        h.flush();
        h.close();
        return size;
      },
      abort: async () => {
        try {
          h.close();
        } catch {
          // closed
        }
      },
    };
  }

  async size(id: string): Promise<number> {
    return (await (await this.#file(id)).getFile()).size;
  }

  async read(id: string, offset: number, length: number): Promise<Uint8Array> {
    const file = await (await this.#file(id)).getFile();
    return new Uint8Array(await file.slice(offset, Math.min(file.size, offset + length)).arrayBuffer());
  }

  async blob(id: string, type?: string): Promise<Blob> {
    const file = await (await this.#file(id)).getFile();
    return type ? file.slice(0, file.size, type) : file;
  }

  async open(id: string, mode: "r" | "rw"): Promise<RandomFile> {
    const fh = await this.#file(id);
    if (mode === "r") {
      const fast = await this.#readOnly(id, fh);
      // A File is a snapshot: once another context writes the file it reads NotReadableError,
      // and a fresh one shows the last flushed bytes (docs/design/03 §3.7.2).
      let file = await fh.getFile();
      const fresh = async <T>(fn: (f: File) => Promise<T>): Promise<T> => {
        try {
          return await fn(file);
        } catch (e) {
          if ((e as { name?: string }).name !== "NotReadableError") throw e;
          file = await fh.getFile();
          return fn(file);
        }
      };
      const ro = () => Object.assign(new Error("read-only"), { name: "NoModificationAllowedError" });
      return {
        size: async () => (fast?.handle() ? fast.handle()!.getSize() : (file = await fh.getFile()).size),
        read: (offset, length) => {
          const h = fast?.handle();
          if (h) {
            const n = Math.max(0, Math.min(length, h.getSize() - offset));
            const buf = new Uint8Array(n);
            const got = n > 0 ? h.read(buf, { at: offset }) : 0;
            return Promise.resolve(got === n ? buf : buf.subarray(0, got));
          }
          return fresh(async (f) => new Uint8Array(await f.slice(offset, offset + length).arrayBuffer()));
        },
        write: async () => {
          throw ro();
        },
        truncate: async () => {
          throw ro();
        },
        flush: async () => {},
        close: async () => fast?.close(),
      };
    }
    if (typeof fh.createSyncAccessHandle !== "function") {
      throw Object.assign(new Error("random-access writes need the storage worker (OPFS sync access handles)"), { name: "NotSupportedError" });
    }
    // Readers holding read-only handles give them up when a writer steals their lock.
    let release: (() => void) | undefined;
    if (this.#locks) {
      await new Promise<void>((granted) => {
        void this.#locks!.request(`graft:sah:${id}`, { mode: "exclusive", steal: true }, () => {
          granted();
          return new Promise<void>((r) => (release = r));
        }).catch(() => granted());
      });
    }
    let h: SyncHandle | undefined;
    for (let i = 0; ; i++) {
      try {
        h = await fh.createSyncAccessHandle();
        break;
      } catch (e) {
        const name = (e as { name?: string }).name;
        if (i >= 40 || (name !== "NoModificationAllowedError" && name !== "InvalidStateError")) {
          release?.();
          throw e;
        }
        await sleep(25);
      }
    }
    const handle = h;
    return {
      size: async () => handle.getSize(),
      read: async (offset, length) => {
        const size = h.getSize();
        const n = Math.max(0, Math.min(length, size - offset));
        const buf = new Uint8Array(n);
        const got = n > 0 ? h.read(buf, { at: offset }) : 0;
        return got === n ? buf : buf.subarray(0, got);
      },
      write: async (offset, data) => handle.write(data, { at: offset }),
      truncate: async (size) => handle.truncate(size),
      flush: async () => handle.flush(),
      close: async () => {
        try {
          handle.close();
        } finally {
          release?.();
        }
      },
    };
  }

  /**
   * A read-only sync access handle where the browser has them (several may coexist, none
   * with a writer): reads without a File per call. Its holder keeps a shared lock that a
   * writer steals, and falls back to File reads when it does.
   */
  async #readOnly(id: string, fh: FileHandleLike): Promise<{ handle(): SyncHandle | null; close(): void } | null> {
    if (this.#readOnlySah === false || !this.#locks || typeof fh.createSyncAccessHandle !== "function") return null;
    let h: SyncHandle | null;
    try {
      h = await fh.createSyncAccessHandle({ mode: "read-only" });
    } catch {
      return null;
    }
    if (h.mode !== "read-only") {
      // The option is not supported: this is an exclusive handle; never hold one for reading.
      h.close();
      this.#readOnlySah = false;
      return null;
    }
    this.#readOnlySah = true;
    let release: (() => void) | undefined;
    const drop = () => {
      try {
        h?.close();
      } catch {
        // closed
      }
      h = null;
    };
    void this.#locks
      .request(`graft:sah:${id}`, { mode: "shared" }, () => new Promise<void>((r) => (release = r)))
      .catch(drop);
    return {
      handle: () => h,
      close: () => {
        drop();
        release?.();
      },
    };
  }

  async remove(id: string): Promise<void> {
    try {
      await (await this.#dir(id, false)).removeEntry(id);
    } catch (e) {
      if ((e as { name?: string }).name !== "NotFoundError") throw e;
    }
  }
}
