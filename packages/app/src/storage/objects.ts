import {
  baseName,
  isTransferred,
  readableFromPort,
  writableToPort,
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
} from "@graftweb/protocol";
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

  equals(other: Directory | File): boolean {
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
    // Larger than one message: stream the rest.
    const parts: Uint8Array[] = [first.data];
    let total = first.data.length;
    const reader = this.readStream({ ...options, offset: first.data.length }).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      total += value.length;
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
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

  /** The file's bytes as a stream, sent by the storage as a PortStream (docs/design/03 §3.6.3). */
  readStream(options: { offset?: number; length?: number } & CallOpts = {}): ReadableStream<Uint8Array> {
    let inner: ReadableStreamDefaultReader<Uint8Array> | null = null;
    return new ReadableStream<Uint8Array>(
      {
        start: async () => {
          const c = await this.ctx.client();
          const ch = new MessageChannel();
          const body: { domain: DomainId; path: string; port: MessagePort; offset?: number; length?: number } = { domain: this.domain, path: this.path, port: ch.port2 };
          if (options.offset !== undefined) body.offset = options.offset;
          if (options.length !== undefined) body.length = options.length;
          const reader = (readableFromPort(ch.port1, { window: c.limits.window }) as ReadableStream<Uint8Array>).getReader();
          try {
            await c.call("rs.open", body, options, [ch.port2]);
          } catch (e) {
            reader.cancel().catch(() => undefined);
            throw e;
          }
          inner = reader;
        },
        pull: async (controller) => {
          const { done, value } = await inner!.read();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        cancel: async (reason) => {
          await inner?.cancel(reason).catch(() => undefined);
        },
      },
      { highWaterMark: 0 },
    );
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
    const ch = new MessageChannel();
    const { ws } = (await c.call("ws.open", { domain: this.domain, path: this.path, options: writeOptions(options), port: ch.port2 }, options, [ch.port2])) as { ws: number };
    // The bytes go as a PortStream (credit window, chunks transferred); ws.close commits them.
    const inner = (writableToPort(ch.port1, { chunkSize: c.limits.chunkBytes }) as WritableStream<Uint8Array>).getWriter();
    let settle!: { resolve: (i: NodeInfo) => void; reject: (e: unknown) => void };
    const result = new Promise<NodeInfo>((resolve, reject) => (settle = { resolve, reject }));
    result.catch(() => undefined);
    const stream = new WritableStream<Uint8Array>({
      // A copy goes: the PortStream transfers what it sends, and a writer may reuse its buffer.
      write: async (chunk) => {
        await inner.write((chunk instanceof Uint8Array ? chunk : toBytes(chunk as ArrayBuffer)).slice());
      },
      close: async () => {
        try {
          await inner.close();
          settle.resolve((await c.call("ws.close", { ws }, options)) as NodeInfo);
        } catch (e) {
          settle.reject(e);
          await c.call("ws.abort", { ws }).catch(() => undefined);
          throw e;
        }
      },
      abort: async (reason) => {
        await inner.abort(reason).catch(() => undefined);
        await c.call("ws.abort", { ws }).catch(() => undefined);
        settle.reject(reason ?? storageError("E_STORAGE_CLOSED", "the write stream was aborted"));
      },
    });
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
