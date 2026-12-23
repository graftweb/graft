/**
 * Where file contents larger than the inline limit live (docs/design/03 §3.4.4): one object
 * per file version, written whole before the metadata transaction that points to it.
 */
export interface ContentWriter {
  readonly id: string;
  write(chunk: Uint8Array): Promise<void>;
  /** Makes the object durable; returns its size. */
  close(): Promise<number>;
  abort(): Promise<void>;
}

export interface RandomFile {
  size(): Promise<number>;
  read(offset: number, length: number): Promise<Uint8Array>;
  write(offset: number, data: Uint8Array): Promise<number>;
  truncate(size: number): Promise<void>;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface ContentBackend {
  readonly kind: string;
  /** Whether `blob()` returns a Blob backed by storage rather than a copy in memory. */
  readonly nativeBlob: boolean;
  create(id: string): Promise<ContentWriter>;
  size(id: string): Promise<number>;
  read(id: string, offset: number, length: number): Promise<Uint8Array>;
  blob(id: string, type?: string): Promise<Blob>;
  open(id: string, mode: "r" | "rw"): Promise<RandomFile>;
  remove(id: string): Promise<void>;
  /** Every object id, for the orphan sweep; undefined where listing is not possible. */
  list?(): AsyncIterable<string>;
}

export function newObjectId(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export function concatBytes(parts: Uint8Array[], total?: number): Uint8Array {
  const size = total ?? parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Contents in memory: the memory backend and tests. */
export class MemoryContent implements ContentBackend {
  readonly kind = "memory";
  readonly nativeBlob = false;
  readonly objects = new Map<string, { data: Uint8Array; size: number }>();

  async create(id: string): Promise<ContentWriter> {
    const parts: Uint8Array[] = [];
    let size = 0;
    let done = false;
    return {
      id,
      write: async (chunk) => {
        if (done) throw new Error("writer closed");
        parts.push(chunk.slice());
        size += chunk.length;
      },
      close: async () => {
        done = true;
        this.objects.set(id, { data: concatBytes(parts, size), size });
        return size;
      },
      abort: async () => {
        done = true;
      },
    };
  }

  #get(id: string) {
    const o = this.objects.get(id);
    if (!o) throw Object.assign(new Error(`object ${id} not found`), { name: "NotFoundError" });
    return o;
  }

  async size(id: string) {
    return this.#get(id).size;
  }

  async read(id: string, offset: number, length: number) {
    const o = this.#get(id);
    const end = Math.min(o.size, offset + length);
    return o.data.slice(Math.min(offset, end), end);
  }

  async blob(id: string, type?: string) {
    const o = this.#get(id);
    return new Blob([o.data.slice(0, o.size)], type ? { type } : {});
  }

  async open(id: string, _mode: "r" | "rw"): Promise<RandomFile> {
    if (!this.objects.has(id)) this.objects.set(id, { data: new Uint8Array(0), size: 0 });
    const get = () => this.#get(id);
    return {
      size: async () => get().size,
      read: async (offset, length) => this.read(id, offset, length),
      write: async (offset, data) => {
        const o = get();
        const end = offset + data.length;
        if (end > o.data.length) {
          const grown = new Uint8Array(Math.max(end, o.data.length * 2));
          grown.set(o.data.subarray(0, o.size));
          o.data = grown;
        }
        if (offset > o.size) o.data.fill(0, o.size, offset);
        o.data.set(data, offset);
        o.size = Math.max(o.size, end);
        return data.length;
      },
      truncate: async (size) => {
        const o = get();
        if (size > o.data.length) {
          const grown = new Uint8Array(size);
          grown.set(o.data.subarray(0, o.size));
          o.data = grown;
        } else if (size > o.size) {
          o.data.fill(0, o.size, size);
        }
        o.size = size;
      },
      flush: async () => {},
      close: async () => {},
    };
  }

  async remove(id: string) {
    this.objects.delete(id);
  }

  async *list() {
    yield* this.objects.keys();
  }
}
