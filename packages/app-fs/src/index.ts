import type { Directory, File, FileHandle as StorageFileHandle } from "@graftweb/app/storage";
import type { NodeInfo } from "@graftweb/protocol";

/** An error shaped like Node's file system errors, with the Graft error as its cause. */
export class FsError extends Error {
  readonly code: string;
  readonly syscall: string;
  readonly path: string;
  constructor(code: string, syscall: string, path: string, cause?: unknown) {
    super(`${code}: ${DESCRIPTIONS[code] ?? "storage error"}, ${syscall} '${path}'`, cause === undefined ? undefined : { cause });
    this.name = "Error";
    this.code = code;
    this.syscall = syscall;
    this.path = path;
  }
}

const DESCRIPTIONS: Record<string, string> = {
  ENOENT: "no such file or directory",
  EEXIST: "file already exists",
  ENOTDIR: "not a directory",
  EISDIR: "illegal operation on a directory",
  ENOTEMPTY: "directory not empty",
  EINVAL: "invalid argument",
  EACCES: "permission denied",
  EBUSY: "resource busy or locked",
  ENOSPC: "no space left on device",
  EBADF: "bad file descriptor",
  EIO: "i/o error",
  ENOTSUP: "operation not supported",
};

function errnoOf(e: unknown): string {
  const d = (e as { detail?: { errno?: string } } | null)?.detail;
  if (d?.errno && d.errno !== "ECONFLICT") return d.errno;
  const code = (e as { code?: string } | null)?.code;
  if (code === "E_STORAGE_CONFLICT") return "EEXIST";
  if (code === "E_TIMEOUT" || code === "E_ABORTED") return "EINTR";
  return "EIO";
}

async function wrap<T>(syscall: string, path: string, p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof FsError) throw e;
    throw new FsError(errnoOf(e), syscall, path, e);
  }
}

export class Stats {
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly birthtimeMs: number;
  readonly atimeMs: number;
  readonly mode: number;
  /** Changes with every change of the file: for conditional writes. */
  readonly etag: string;
  readonly #kind: NodeInfo["kind"];
  constructor(info: NodeInfo) {
    this.size = info.size;
    this.mtimeMs = info.mtime;
    this.ctimeMs = info.ctime;
    this.birthtimeMs = info.ctime;
    this.atimeMs = info.mtime;
    this.mode = info.kind === "directory" ? 0o40755 : 0o100644;
    this.etag = info.etag;
    this.#kind = info.kind;
  }
  get mtime(): Date {
    return new Date(this.mtimeMs);
  }
  get ctime(): Date {
    return new Date(this.ctimeMs);
  }
  get birthtime(): Date {
    return new Date(this.birthtimeMs);
  }
  get atime(): Date {
    return new Date(this.atimeMs);
  }
  isFile(): boolean {
    return this.#kind === "file";
  }
  isDirectory(): boolean {
    return this.#kind === "directory";
  }
  isSymbolicLink(): boolean {
    return false;
  }
}

export class Dirent {
  constructor(
    readonly name: string,
    readonly parentPath: string,
    private readonly kind: NodeInfo["kind"],
  ) {}
  isFile(): boolean {
    return this.kind === "file";
  }
  isDirectory(): boolean {
    return this.kind === "directory";
  }
  isSymbolicLink(): boolean {
    return false;
  }
}

export type Encoding = "utf8" | "utf-8";
export type ReadOptions = Encoding | { encoding?: Encoding | null; signal?: AbortSignal } | null;
export type WriteFlag = "w" | "wx" | "a" | "ax";
export type WriteOptions = Encoding | { encoding?: Encoding | null; flag?: WriteFlag; signal?: AbortSignal } | null;
export type Data = string | Uint8Array | ArrayBuffer | ArrayBufferView | Blob;

const enc = new TextEncoder();
const dec = new TextDecoder();

function bytesOf(data: Data): Uint8Array | Blob {
  if (typeof data === "string") return enc.encode(data);
  if (data instanceof Uint8Array || (typeof Blob !== "undefined" && data instanceof Blob)) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  const v = data as ArrayBufferView;
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

function encodingOf(o: ReadOptions | WriteOptions | undefined): Encoding | undefined {
  if (typeof o === "string") return o;
  return o?.encoding ?? undefined;
}

/** A FileHandle like node:fs/promises' (positions are byte offsets; a null position uses the handle's own). */
export class FsFileHandle {
  readonly #h: StorageFileHandle;
  readonly #path: string;
  readonly #append: boolean;
  #position = 0;
  constructor(h: StorageFileHandle, path: string, append: boolean) {
    this.#h = h;
    this.#path = path;
    this.#append = append;
  }

  async read(buffer: Uint8Array, offset = 0, length = buffer.byteLength - offset, position: number | null = null): Promise<{ bytesRead: number; buffer: Uint8Array }> {
    const at = position ?? this.#position;
    const got = await wrap("read", this.#path, this.#h.read(at, length));
    buffer.set(got, offset);
    if (position === null) this.#position += got.length;
    return { bytesRead: got.length, buffer };
  }

  async write(data: Uint8Array | string, offset = 0, length?: number, position: number | null = null): Promise<{ bytesWritten: number }> {
    const bytes = typeof data === "string" ? enc.encode(data) : data.subarray(offset, length === undefined ? undefined : offset + length);
    const at = this.#append ? this.#h.size : (position ?? this.#position);
    const n = await wrap("write", this.#path, this.#h.write(at, bytes));
    if (position === null || this.#append) this.#position = at + n;
    return { bytesWritten: n };
  }

  async truncate(len = 0): Promise<void> {
    await wrap("ftruncate", this.#path, this.#h.truncate(len));
  }

  /** The node's metadata with the size as this handle sees it (committed at close). */
  async stat(): Promise<Stats> {
    const info = await wrap("fstat", this.#path, this.#h.file.stat());
    return new Stats({ ...info, size: this.#h.size });
  }

  async sync(): Promise<void> {
    if (this.#h.mode === "rw") await wrap("fsync", this.#path, this.#h.flush());
  }

  datasync(): Promise<void> {
    return this.sync();
  }

  async readFile(options?: ReadOptions): Promise<Uint8Array | string> {
    const size = this.#h.size;
    const data = await wrap("read", this.#path, this.#h.read(0, size));
    return encodingOf(options) ? dec.decode(data) : data;
  }

  async writeFile(data: string | Uint8Array): Promise<void> {
    const bytes = typeof data === "string" ? enc.encode(data) : data;
    await this.truncate(0);
    await wrap("write", this.#path, this.#h.write(0, bytes));
  }

  async close(): Promise<void> {
    await wrap("close", this.#path, this.#h.close());
  }
}

export interface GraftFs {
  readFile(path: string, options: Encoding | { encoding: Encoding }): Promise<string>;
  readFile(path: string, options?: ReadOptions): Promise<Uint8Array>;
  writeFile(path: string, data: Data, options?: WriteOptions): Promise<void>;
  appendFile(path: string, data: string | Uint8Array, options?: WriteOptions): Promise<void>;
  readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>;
  readdir(path: string, options?: { withFileTypes?: false } | Encoding | null): Promise<string[]>;
  stat(path: string): Promise<Stats>;
  lstat(path: string): Promise<Stats>;
  mkdir(path: string, options?: { recursive?: boolean } | number): Promise<string | undefined>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  rmdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  unlink(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  copyFile(from: string, to: string, mode?: number): Promise<void>;
  access(path: string, mode?: number): Promise<void>;
  exists(path: string): Promise<boolean>;
  open(path: string, flags?: string): Promise<FsFileHandle>;
  chmod(path: string, mode: number): Promise<void>;
  /** The storage object behind a path. */
  file(path: string): File;
  dir(path: string): Directory;
}

/** fs.constants.COPYFILE_EXCL */
export const COPYFILE_EXCL = 1;

/**
 * A node:fs/promises-style view of a storage directory (docs/design/03 §3.5.3). Paths are
 * POSIX-like; "/" is `root`, relative paths are taken from it too.
 */
export function createFs(root: Directory): GraftFs {
  const rel = (p: string): string => {
    if (typeof p !== "string") throw new FsError("EINVAL", "path", String(p));
    const out: string[] = [];
    for (const seg of p.split("/")) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") out.pop();
      else out.push(seg);
    }
    return out.join("/");
  };
  const file = (p: string) => {
    const r = rel(p);
    if (r === "") throw new FsError("EISDIR", "open", p);
    return root.file(r);
  };
  const dir = (p: string) => root.dir(rel(p));

  const fs: GraftFs = {
    file,
    dir,

    async readFile(path: string, options?: ReadOptions): Promise<never> {
      const data = await wrap("open", path, file(path).bytes(signalOf(options)));
      return (encodingOf(options) ? dec.decode(data) : data) as never;
    },

    async writeFile(path, data, options) {
      const flag = typeof options === "object" && options ? options.flag : undefined;
      if (flag === "a" || flag === "ax") return fs.appendFile(path, typeof data === "string" ? data : (bytesOf(data) as Uint8Array), options);
      const o: { ifNoneMatch?: "*"; signal?: AbortSignal } = signalOf(options);
      if (flag === "wx") o.ifNoneMatch = "*";
      await wrap("open", path, file(path).write(bytesOf(data), o));
    },

    async appendFile(path, data, options) {
      const f = file(path);
      const h = await wrap("open", path, f.open({ mode: "rw", create: true, ...signalOf(options) }));
      try {
        await wrap("write", path, h.write(h.size, typeof data === "string" ? enc.encode(data) : data));
      } finally {
        await h.close().catch(() => undefined);
      }
    },

    async readdir(path: string, options?: { withFileTypes?: boolean } | Encoding | null): Promise<never> {
      const entries = await wrap("scandir", path, dir(path).entries());
      if (typeof options === "object" && options?.withFileTypes) {
        const parent = "/" + rel(path);
        return entries.map((e) => new Dirent(e.name, parent, e.kind)) as never;
      }
      return entries.map((e) => e.name) as never;
    },

    async stat(path) {
      const r = rel(path);
      return new Stats(await wrap("stat", path, (r === "" ? root : root.dir(r)).stat()));
    },

    lstat(path) {
      return fs.stat(path);
    },

    async mkdir(path, options) {
      const recursive = typeof options === "object" && options.recursive === true;
      await wrap("mkdir", path, dir(path).create({ recursive }));
      return recursive ? "/" + rel(path) : undefined;
    },

    async rm(path, options = {}) {
      const r = rel(path);
      try {
        const info = await (r === "" ? root : root.dir(r)).stat();
        if (info.kind === "directory") {
          if (!options.recursive) throw new FsError("EISDIR", "rm", path);
          await root.dir(r).delete({ recursive: true });
        } else {
          await root.file(r).delete();
        }
      } catch (e) {
        if (options.force && errnoOf(e) === "ENOENT") return;
        if (e instanceof FsError) throw e;
        throw new FsError(errnoOf(e), "rm", path, e);
      }
    },

    async rmdir(path, options = {}) {
      const s = await fs.stat(path);
      if (!s.isDirectory()) throw new FsError("ENOTDIR", "rmdir", path);
      await wrap("rmdir", path, dir(path).delete({ recursive: options.recursive ?? false }));
    },

    async unlink(path) {
      const s = await wrap("unlink", path, fs.stat(path));
      if (s.isDirectory()) throw new FsError("EISDIR", "unlink", path);
      await wrap("unlink", path, file(path).delete());
    },

    async rename(from, to) {
      const s = await wrap("rename", from, fs.stat(from));
      // Node's rename replaces an existing target.
      if (s.isDirectory()) await wrap("rename", from, dir(from).moveTo(dir(to).parent() ?? root, { name: dir(to).name, overwrite: true }));
      else await wrap("rename", from, file(from).moveTo(file(to), { overwrite: true }));
    },

    async copyFile(from, to, mode = 0) {
      await wrap("copyfile", from, file(from).copyTo(file(to), { overwrite: (mode & COPYFILE_EXCL) === 0 }));
    },

    async access(path) {
      await fs.stat(path);
    },

    async exists(path) {
      return fs.stat(path).then(
        () => true,
        (e) => {
          if ((e as FsError).code === "ENOENT") return false;
          throw e;
        },
      );
    },

    async open(path, flags = "r") {
      const f = file(path);
      const writable = flags !== "r";
      if (flags.startsWith("wx") || flags.startsWith("ax")) {
        await wrap("open", path, f.write(new Uint8Array(0), { ifNoneMatch: "*" }));
      }
      const create = flags.startsWith("w") || flags.startsWith("a");
      const h = await wrap("open", path, f.open({ mode: writable ? "rw" : "r", create }));
      if (flags.startsWith("w")) await wrap("open", path, h.truncate(0));
      return new FsFileHandle(h, path, flags.startsWith("a"));
    },

    async chmod(path) {
      await fs.stat(path);
    },
  };
  return fs;
}

function signalOf(o: unknown): { signal?: AbortSignal } {
  const s = typeof o === "object" && o !== null ? (o as { signal?: AbortSignal }).signal : undefined;
  return s ? { signal: s } : {};
}
