import {
  baseName,
  isTransferred,
  joinPath,
  normalizePath,
  parentPath,
  storageError,
  type Access,
  type ChangeRecord,
  type DomainId,
  type ListResult,
  type NodeInfo,
  type Subscription,
  type Transferred,
  type WatchFilter,
  type WriteOptions,
} from "@graft/protocol";
import type { CallOpts, StorageClient } from "./client.js";

/** What the storage objects need from their session. */
export interface StorageContext {
  client(): Promise<StorageClient>;
  watch(filter: WatchFilter, cb: (records: ChangeRecord[]) => void): Subscription;
}

export type WriteData =
  | string
  | Uint8Array
  | ArrayBuffer
  | Blob
  | ReadableStream<Uint8Array>
  | Transferred<Uint8Array | ArrayBuffer>;

export interface FileWriteOptions extends WriteOptions, CallOpts {
  /** Transfer the bytes instead of copying them (the caller's buffer is detached). */
  transfer?: boolean;
}

export interface Entry {
  kind: NodeInfo["kind"];
  name: string;
  info: NodeInfo;
  file?: File;
  directory?: Directory;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBytes(data: Uint8Array | ArrayBuffer): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

function bufferOf(b: Uint8Array): ArrayBuffer {
  return b.buffer as ArrayBuffer;
}

abstract class Node {
  readonly domain: DomainId;
  readonly path: string;
  protected readonly ctx: StorageContext;

  constructor(ctx: StorageContext, domain: DomainId, path: string) {
    this.ctx = ctx;
    this.domain = domain;
    this.path = normalizePath(path);
  }

  get name(): string {
    return baseName(this.path);
  }

  parent(): Directory | null {
    return this.path === "" ? null : new Directory(this.ctx, this.domain, parentPath(this.path));
  }

  async stat(opts?: CallOpts): Promise<NodeInfo> {
    return (await this.call("stat", { domain: this.domain, path: this.path }, opts)) as NodeInfo;
  }

  async exists(opts?: CallOpts): Promise<boolean> {
    try {
      await this.stat(opts);
      return true;
    } catch (e) {
      if ((e as { code?: string }).code === "E_STORAGE_NOT_FOUND") return false;
      throw e;
    }
  }

  async setMeta(meta: Record<string, string> | null, options: { type?: string | null } & CallOpts = {}): Promise<NodeInfo> {
    const body: { domain: DomainId; path: string; meta: Record<string, string> | null; type?: string | null } = { domain: this.domain, path: this.path, meta };
    if (options.type !== undefined) body.type = options.type;
    return (await this.call("setMeta", body, options)) as NodeInfo;
  }

  equals(other: Node): boolean {
    return other.domain === this.domain && other.path === this.path;
  }

  toJSON(): { domain: DomainId; path: string; kind: "file" | "directory" } {
    return { domain: this.domain, path: this.path, kind: this instanceof Directory ? "directory" : "file" };
  }

  protected async call(op: Parameters<StorageClient["call"]>[0], body: never | object, opts?: CallOpts, transfer?: Transferable[]): Promise<unknown> {
    const c = await this.ctx.client();
    return c.call(op as never, body as never, opts, transfer);
  }

  protected async moveOrCopy(op: "move" | "copy", to: Node, overwrite: boolean, opts?: CallOpts): Promise<NodeInfo> {
    return (await this.call(op, { domain: this.domain, path: this.path, to: { domain: to.domain, path: to.path }, overwrite }, opts)) as NodeInfo;
  }

  protected watchFilter(recursive: boolean): WatchFilter {
    return { domain: this.domain, path: this.path, recursive };
  }
}

/** A directory of a storage domain: a value object (docs/design/03 §3.5.1). */
export class Directory extends Node {
  dir(path: string): Directory {
    return new Directory(this.ctx, this.domain, joinPath(this.path, path));
  }

  file(path: string): File {
    const p = joinPath(this.path, path);
    if (p === "") throw storageError("E_STORAGE_INVALID", "a file needs a name");
    return new File(this.ctx, this.domain, p);
  }

  async create(options: { recursive?: boolean } & CallOpts = { recursive: true }): Promise<NodeInfo> {
    return (await this.call("mkdir", { domain: this.domain, path: this.path, recursive: options.recursive ?? true }, options)) as NodeInfo;
  }

  async *list(options: { limit?: number } & CallOpts = {}): AsyncIterableIterator<Entry> {
    let cursor: string | undefined;
    for (;;) {
      const body: { domain: DomainId; path: string; cursor?: string; limit?: number } = { domain: this.domain, path: this.path };
      if (cursor !== undefined) body.cursor = cursor;
      if (options.limit !== undefined) body.limit = options.limit;
      const page = (await this.call("list", body, options)) as ListResult;
      for (const info of page.entries) yield this.#entry(info);
      if (page.cursor === undefined) return;
      cursor = page.cursor;
    }
  }

  async entries(options: CallOpts = {}): Promise<Entry[]> {
    const out: Entry[] = [];
    for await (const e of this.list(options)) out.push(e);
    return out;
  }

  /** Every entry below this directory, depth first; `filter` false skips an entry (and a directory's subtree). */
  async *walk(options: { filter?: (info: NodeInfo) => boolean } & CallOpts = {}): AsyncIterableIterator<Entry> {
    for await (const e of this.list(options)) {
      if (options.filter && !options.filter(e.info)) continue;
      yield e;
      if (e.directory) yield* e.directory.walk(options);
    }
  }

  async delete(options: { recursive?: boolean } & CallOpts = {}): Promise<void> {
    await this.call("remove", { domain: this.domain, path: this.path, recursive: options.recursive ?? false }, options);
  }

  /** Moves this directory into `target` (keeping its name), or to `target` itself with `{ as: "name" }`. */
  async moveTo(target: Directory, options: { name?: string; overwrite?: boolean } & CallOpts = {}): Promise<Directory> {
    const to = target.dir(options.name ?? this.name);
    await this.moveOrCopy("move", to, options.overwrite ?? false, options);
    return to;
  }

  async rename(name: string, options: { overwrite?: boolean } & CallOpts = {}): Promise<Directory> {
    const to = this.parent()!.dir(name);
    await this.moveOrCopy("move", to, options.overwrite ?? false, options);
    return to;
  }

  async copyTo(target: Directory, options: { name?: string; overwrite?: boolean } & CallOpts = {}): Promise<Directory> {
    const to = target.dir(options.name ?? this.name);
    await this.moveOrCopy("copy", to, options.overwrite ?? false, options);
    return to;
  }

  /** Changes in this directory (and below with `recursive`). */
  watch(cb: (changes: ChangeRecord[]) => void, options: { recursive?: boolean } = {}): Subscription {
    return this.ctx.watch(this.watchFilter(options.recursive ?? false), cb);
  }

  #entry(info: NodeInfo): Entry {
    const e: Entry = { kind: info.kind, name: info.name, info };
    if (info.kind === "directory") e.directory = new Directory(this.ctx, this.domain, info.path);
    else e.file = new File(this.ctx, this.domain, info.path);
    return e;
  }
}

/** A file of a storage domain: a value object (docs/design/03 §3.5.1). */
export class File extends Node {
  async bytes(options: CallOpts = {}): Promise<Uint8Array> {
    const c = await this.ctx.client();
    const first = (await c.call("read", { domain: this.domain, path: this.path, offset: 0, length: c.limits.maxMessageBytes }, options)) as {
      data: Uint8Array;
      info: NodeInfo;
    };
    if (first.info.size <= first.data.length) return first.data;
    // Larger than one message: read the rest through a read handle, a window of chunks at a time.
    const h = await this.open({ mode: "r", ...options });
    try {
      const size = h.size;
      const out = new Uint8Array(size);
      const chunk = c.limits.chunkBytes;
      const reads: Array<Promise<void>> = [];
      for (let at = 0; at < size; at += chunk) {
        reads.push(h.read(at, Math.min(chunk, size - at), undefined, options).then((b) => out.set(b, at)));
        if (reads.length >= c.limits.window) await reads.shift();
      }
      await Promise.all(reads);
      return out;
    } finally {
      await h.close().catch(() => undefined);
    }
  }

  async readText(options: CallOpts = {}): Promise<string> {
    return decoder.decode(await this.bytes(options));
  }

  async readJSON<T = unknown>(options: CallOpts = {}): Promise<T> {
    return JSON.parse(await this.readText(options)) as T;
  }

  /** A Blob of the file; backed by storage where the backend allows, so its bytes need not pass through here. */
  async blob(options: CallOpts = {}): Promise<Blob> {
    return (await this.call("blob", { domain: this.domain, path: this.path }, options)) as Blob;
  }

  readStream(options: { offset?: number; length?: number } & CallOpts = {}): ReadableStream<Uint8Array> {
    let h: FileHandle | null = null;
    let at = options.offset ?? 0;
    let end = 0;
    const inflight: Array<Promise<Uint8Array>> = [];
    let next = at;
    let chunk = 0;
    let window = 1;
    const fill = () => {
      while (h && inflight.length < window && next < end) {
        const len = Math.min(chunk, end - next);
        inflight.push(h.read(next, len, undefined, options));
        next += len;
      }
    };
    return new ReadableStream<Uint8Array>({
      start: async () => {
        const c = await this.ctx.client();
        chunk = c.limits.chunkBytes;
        window = c.limits.window;
        h = await this.open({ mode: "r", ...options });
        end = options.length === undefined ? h.size : Math.min(h.size, at + options.length);
        fill();
      },
      pull: async (controller) => {
        if (!h) return;
        const p = inflight.shift();
        if (!p) {
          await h.close().catch(() => undefined);
          h = null;
          controller.close();
          return;
        }
        const data = await p;
        at += data.length;
        fill();
        if (data.length > 0) controller.enqueue(data);
        if (inflight.length === 0 && next >= end) {
          await h.close().catch(() => undefined);
          h = null;
          controller.close();
        }
      },
      cancel: async () => {
        await h?.close().catch(() => undefined);
        h = null;
      },
    });
  }

  /** Replaces the file's content atomically: readers see the old or the whole new one. */
  async write(data: WriteData, options: FileWriteOptions = {}): Promise<NodeInfo> {
    const c = await this.ctx.client();
    const opts = writeOptions(options);
    if (data instanceof ReadableStream) {
      const ws = await this.writeStream(options);
      await data.pipeTo(ws);
      return (ws as WritableStream<Uint8Array> & { result: Promise<NodeInfo> }).result;
    }
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      return (await c.call("write", { domain: this.domain, path: this.path, data, options: opts }, options)) as NodeInfo;
    }
    let transfer = options.transfer ?? false;
    let raw: Uint8Array | ArrayBuffer;
    if (typeof data === "string") raw = encoder.encode(data);
    else if (isTransferred(data)) {
      raw = data.value as Uint8Array | ArrayBuffer;
      transfer = true;
    } else raw = data as Uint8Array | ArrayBuffer;
    let bytes = toBytes(raw);
    if (bytes.length > c.limits.maxMessageBytes) {
      const ws = await this.writeStream({ ...options, sizeHint: bytes.length });
      const w = ws.getWriter();
      for (let at = 0; at < bytes.length; at += c.limits.chunkBytes) await w.write(bytes.subarray(at, at + c.limits.chunkBytes));
      await w.close();
      return (ws as WritableStream<Uint8Array> & { result: Promise<NodeInfo> }).result;
    }
    if (transfer && (bytes.byteOffset !== 0 || bytes.byteLength !== bytes.buffer.byteLength)) bytes = bytes.slice();
    else if (!transfer) bytes = bytes.slice();
    return (await c.call("write", { domain: this.domain, path: this.path, data: bytes, options: opts }, options, [bufferOf(bytes)])) as NodeInfo;
  }

  writeText(text: string, options: FileWriteOptions = {}): Promise<NodeInfo> {
    return this.write(encoder.encode(text), { type: "text/plain;charset=utf-8", ...options, transfer: true });
  }

  writeJSON(value: unknown, options: FileWriteOptions = {}): Promise<NodeInfo> {
    return this.write(encoder.encode(JSON.stringify(value)), { type: "application/json", ...options, transfer: true });
  }

  /**
   * A stream whose bytes replace the file when it closes (aborting it changes nothing).
   * Its `result` resolves to the committed node.
   */
  async writeStream(options: FileWriteOptions = {}): Promise<WritableStream<Uint8Array> & { result: Promise<NodeInfo> }> {
    const c = await this.ctx.client();
    const { ws } = (await c.call("ws.open", { domain: this.domain, path: this.path, options: writeOptions(options) }, options)) as { ws: number };
    const inflight: Array<Promise<unknown>> = [];
    let settle!: { resolve: (i: NodeInfo) => void; reject: (e: unknown) => void };
    const result = new Promise<NodeInfo>((resolve, reject) => (settle = { resolve, reject }));
    result.catch(() => undefined);
    const send = async (bytes: Uint8Array) => {
      for (let at = 0; at < bytes.length; at += c.limits.chunkBytes) {
        const part = bytes.slice(at, at + c.limits.chunkBytes);
        inflight.push(c.call("ws.write", { ws, data: part }, options, [bufferOf(part)]));
        if (inflight.length >= c.limits.window) await inflight.shift();
      }
    };
    const stream = new WritableStream<Uint8Array>(
      {
        write: async (chunk) => {
          await send(chunk instanceof Uint8Array ? chunk : toBytes(chunk as ArrayBuffer));
        },
        close: async () => {
          try {
            await Promise.all(inflight);
            settle.resolve((await c.call("ws.close", { ws }, options)) as NodeInfo);
          } catch (e) {
            settle.reject(e);
            await c.call("ws.abort", { ws }).catch(() => undefined);
            throw e;
          }
        },
        abort: async (reason) => {
          await Promise.allSettled(inflight);
          await c.call("ws.abort", { ws }).catch(() => undefined);
          settle.reject(reason ?? storageError("E_STORAGE_CLOSED", "the write stream was aborted"));
        },
      },
      { highWaterMark: c.limits.window },
    );
    return Object.assign(stream, { result });
  }

  async open(options: { mode?: Access; create?: boolean; ifAvailable?: boolean } & CallOpts = {}): Promise<FileHandle> {
    const mode = options.mode ?? "r";
    const body: { domain: DomainId; path: string; mode: Access; create?: boolean; ifAvailable?: boolean } = { domain: this.domain, path: this.path, mode };
    if (options.create !== undefined) body.create = options.create;
    if (options.ifAvailable !== undefined) body.ifAvailable = options.ifAvailable;
    const c = await this.ctx.client();
    const r = (await c.call("open", body, options)) as { h: number; size: number; info: NodeInfo };
    return new FileHandle(c, this, r.h, mode, r.size);
  }

  /** Moves the file into a directory (keeping its name) or to another file's place. */
  async moveTo(target: Directory | File, options: { overwrite?: boolean } & CallOpts = {}): Promise<File> {
    const to = target instanceof Directory ? target.file(this.name) : target;
    await this.moveOrCopy("move", to, options.overwrite ?? false, options);
    return to;
  }

  async rename(name: string, options: { overwrite?: boolean } & CallOpts = {}): Promise<File> {
    return this.moveTo(this.parent()!.file(name), options);
  }

  async copyTo(target: Directory | File, options: { overwrite?: boolean } & CallOpts = {}): Promise<File> {
    const to = target instanceof Directory ? target.file(this.name) : target;
    await this.moveOrCopy("copy", to, options.overwrite ?? false, options);
    return to;
  }

  async delete(options: CallOpts = {}): Promise<void> {
    await this.call("remove", { domain: this.domain, path: this.path }, options);
  }

  watch(cb: (changes: ChangeRecord[]) => void): Subscription {
    return this.ctx.watch(this.watchFilter(false), cb);
  }
}

/** An open file for random access (docs/design/03 §3.7.2). Close it, or use `await using`. */
export class FileHandle {
  readonly file: File;
  readonly mode: Access;
  /** Size when opened, kept up to date by this handle's own writes and truncates. */
  size: number;
  readonly #client: StorageClient;
  readonly #h: number;
  #closed: Promise<NodeInfo> | null = null;

  constructor(client: StorageClient, file: File, h: number, mode: Access, size: number) {
    this.#client = client;
    this.file = file;
    this.#h = h;
    this.mode = mode;
    this.size = size;
  }

  get closed(): boolean {
    return this.#closed !== null;
  }

  async read(offset: number, length: number, into?: Uint8Array, options: CallOpts = {}): Promise<Uint8Array> {
    this.#open();
    const data = (await this.#client.call("h.read", { h: this.#h, offset, length }, options)) as Uint8Array;
    if (!into) return data;
    into.set(data.subarray(0, Math.min(data.length, into.length)));
    return into.subarray(0, Math.min(data.length, into.length));
  }

  async write(offset: number, data: Uint8Array | ArrayBuffer | string, options: CallOpts & { transfer?: boolean } = {}): Promise<number> {
    this.#open();
    let bytes = typeof data === "string" ? encoder.encode(data) : toBytes(data);
    if (!options.transfer || bytes.byteOffset !== 0 || bytes.byteLength !== bytes.buffer.byteLength) bytes = bytes.slice();
    const n = (await this.#client.call("h.write", { h: this.#h, offset, data: bytes }, options, [bufferOf(bytes)])) as number;
    this.size = Math.max(this.size, offset + n);
    return n;
  }

  async truncate(size: number, options: CallOpts = {}): Promise<void> {
    this.#open();
    await this.#client.call("h.truncate", { h: this.#h, size }, options);
    this.size = size;
  }

  async flush(options: CallOpts = {}): Promise<void> {
    this.#open();
    await this.#client.call("h.flush", { h: this.#h }, options);
  }

  /** Commits an rw handle's size and etag; returns the node as it is now. */
  close(options: CallOpts = {}): Promise<NodeInfo> {
    if (!this.#closed) this.#closed = this.#client.call("h.close", { h: this.#h }, options) as Promise<NodeInfo>;
    return this.#closed;
  }

  #open(): void {
    if (this.#closed) throw storageError("E_STORAGE_CLOSED", "the file handle is closed", { domain: this.file.domain, path: this.file.path });
  }
}

// `await using h = await file.open(...)` where the runtime has explicit resource management.
const asyncDispose = (Symbol as { asyncDispose?: symbol }).asyncDispose;
if (asyncDispose) {
  Object.defineProperty(FileHandle.prototype, asyncDispose, {
    value(this: FileHandle) {
      return this.close().then(
        () => undefined,
        () => undefined,
      );
    },
  });
}

function writeOptions(o: FileWriteOptions): WriteOptions {
  const out: WriteOptions = {};
  if (o.ifMatch !== undefined) out.ifMatch = o.ifMatch;
  if (o.ifNoneMatch !== undefined) out.ifNoneMatch = o.ifNoneMatch;
  if (o.createParents !== undefined) out.createParents = o.createParents;
  if (o.type !== undefined) out.type = o.type;
  if (o.meta !== undefined) out.meta = o.meta;
  if (o.sizeHint !== undefined) out.sizeHint = o.sizeHint;
  return out;
}
