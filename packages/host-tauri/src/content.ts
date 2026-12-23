import type { ContentBackend, ContentWriter, RandomFile } from "@graftweb/host";
import { asError, cmd, type Invoke } from "./invoke.js";

const call = <T>(invoke: Invoke, name: string, args?: Record<string, unknown> | Uint8Array, headers?: Record<string, string>) =>
  invoke<T>(cmd(name), args, headers ? { headers } : undefined).catch((e) => { throw asError(e); });

/** Raw command results arrive as an ArrayBuffer (tauri::ipc::Response). */
const bytes = (v: unknown): Uint8Array => (v instanceof Uint8Array ? v : new Uint8Array(v as ArrayBuffer));

/** File contents on disk under <app data>/graft/objects, through the plugin's commands (docs/design/03 §3.4.1). */
export class NativeContent implements ContentBackend {
  readonly kind = "tauri";
  readonly nativeBlob = false;
  constructor(private readonly invoke: Invoke) {}

  async create(id: string): Promise<ContentWriter> {
    const handle = await call<number>(this.invoke, "obj_create", { id });
    const invoke = this.invoke;
    return {
      id,
      write: (chunk) => call<void>(invoke, "obj_append", chunk, { "x-graft-handle": String(handle) }),
      close: () => call<number>(invoke, "obj_commit", { handle }),
      abort: () => call<void>(invoke, "obj_abort", { handle }),
    };
  }
  size(id: string) {
    return call<number>(this.invoke, "obj_size", { id });
  }
  async read(id: string, offset: number, length: number) {
    return bytes(await call(this.invoke, "obj_read", { id, offset, length: Math.min(length, Number.MAX_SAFE_INTEGER) }));
  }
  async blob(id: string, type?: string) {
    const size = await this.size(id);
    return new Blob([(await this.read(id, 0, size)) as BlobPart], type ? { type } : {});
  }
  async open(id: string, mode: "r" | "rw"): Promise<RandomFile> {
    const handle = await call<number>(this.invoke, "obj_open", { id, write: mode === "rw" });
    const invoke = this.invoke;
    return {
      size: () => call<number>(invoke, "file_size", { handle }),
      read: async (offset, length) => bytes(await call(invoke, "file_read", { handle, offset, length })),
      write: (offset, data) => call<number>(invoke, "file_write", data, { "x-graft-handle": String(handle), "x-graft-offset": String(offset) }),
      truncate: (size) => call<void>(invoke, "file_truncate", { handle, size }),
      flush: () => call<void>(invoke, "file_flush", { handle }),
      close: () => call<void>(invoke, "file_close", { handle }),
    };
  }
  remove(id: string) {
    return call<void>(this.invoke, "obj_remove", { id });
  }
  async *list() {
    for (const id of await call<string[]>(this.invoke, "obj_list")) yield id;
  }
}
