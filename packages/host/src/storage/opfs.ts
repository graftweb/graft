import type { ContentBackend, ContentWriter, RandomFile } from "./content.js";

interface SyncHandle {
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

  constructor(root?: DirHandleLike) {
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
      return {
        id,
        write: async (chunk) => {
          await w.write(chunk);
          size += chunk.length;
        },
        close: async () => {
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
        size: async () => (file = await fh.getFile()).size,
        read: (offset, length) => fresh(async (f) => new Uint8Array(await f.slice(offset, offset + length).arrayBuffer())),
        write: async () => {
          throw ro();
        },
        truncate: async () => {
          throw ro();
        },
        flush: async () => {},
        close: async () => {},
      };
    }
    if (typeof fh.createSyncAccessHandle !== "function") {
      throw Object.assign(new Error("random-access writes need the storage worker (OPFS sync access handles)"), { name: "NotSupportedError" });
    }
    const h = await fh.createSyncAccessHandle();
    return {
      size: async () => h.getSize(),
      read: async (offset, length) => {
        const size = h.getSize();
        const n = Math.max(0, Math.min(length, size - offset));
        const buf = new Uint8Array(n);
        const got = n > 0 ? h.read(buf, { at: offset }) : 0;
        return got === n ? buf : buf.subarray(0, got);
      },
      write: async (offset, data) => h.write(data, { at: offset }),
      truncate: async (size) => h.truncate(size),
      flush: async () => h.flush(),
      close: async () => h.close(),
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
