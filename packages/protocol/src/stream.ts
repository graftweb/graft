/**
 * PortStream: Web Streams over a MessagePort with credit-based flow control
 * (docs/design/02 §8.1). The consumer grants credits (initially the window); the
 * producer sends one chunk per credit, so at most window chunks are in flight.
 * Binary chunks are split to at most chunkSize bytes and transferred, not copied.
 *
 *   consumer → producer   { t: "credit", n }   { t: "cancel", reason? }
 *   producer → consumer   { t: "chunk", data } { t: "end" } { t: "error", e }
 */
import { GraftError, fromWireError, toWireError } from "./errors.js";

export interface PortStreamOptions {
  /** Largest binary chunk, default 1 MiB. */
  chunkSize?: number;
  /** Chunks in flight, default 4. */
  window?: number;
  /** Streams of a channel: failed together with E_DISCONNECTED when it goes away. */
  set?: StreamSet;
}

/** The open stream ends of one channel. */
export class StreamSet {
  private readonly ends = new Set<(e: GraftError) => void>();
  add(fail: (e: GraftError) => void): () => void {
    this.ends.add(fail);
    return () => this.ends.delete(fail);
  }
  get size(): number {
    return this.ends.size;
  }
  /** Fail every stream still open (the channel is gone). */
  failAll(error: GraftError = new GraftError("E_DISCONNECTED", "the other side of the stream is gone")): void {
    const ends = [...this.ends];
    this.ends.clear();
    for (const fail of ends) fail(error);
  }
}

export const DEFAULT_CHUNK_SIZE = 1 << 20;
export const DEFAULT_WINDOW = 4;

export interface StreamPort {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  start?(): void;
  close(): void;
}

type Msg = { t: "credit"; n: number } | { t: "cancel"; reason?: string } | { t: "chunk"; data: unknown } | { t: "end" } | { t: "error"; e: unknown };

function pieces(chunk: unknown, chunkSize: number): { data: unknown; xs: Transferable[] }[] {
  if (chunk instanceof ArrayBuffer) {
    if (chunk.byteLength <= chunkSize) return [{ data: chunk, xs: [chunk] }];
    return pieces(new Uint8Array(chunk), chunkSize);
  }
  if (ArrayBuffer.isView(chunk) && chunk.buffer instanceof ArrayBuffer) {
    const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const whole = chunk instanceof Uint8Array && bytes.byteOffset === 0 && bytes.byteLength === chunk.buffer.byteLength;
    if (whole && bytes.byteLength <= chunkSize) return [{ data: chunk, xs: [chunk.buffer] }];
    const out: { data: unknown; xs: Transferable[] }[] = [];
    for (let i = 0; i < bytes.byteLength; i += chunkSize) {
      const part = bytes.slice(i, Math.min(i + chunkSize, bytes.byteLength));
      out.push({ data: part, xs: [part.buffer] });
    }
    return out.length ? out : [{ data: new Uint8Array(0), xs: [] }];
  }
  return [{ data: chunk, xs: [] }];
}

/** The producing end: write() waits for credit. */
class Producer {
  private credits = 0;
  private waiters: { resolve(): void; reject(e: GraftError): void }[] = [];
  private cancelled: GraftError | undefined;
  private done = false;
  onCancel: ((e: GraftError) => void) | undefined;
  private readonly listener = (event: { data: unknown }) => {
    const m = event.data as Msg | null;
    if (!m || typeof m !== "object") return;
    if (m.t === "credit" && typeof m.n === "number" && m.n > 0) {
      this.credits += m.n;
      while (this.credits > 0 && this.waiters.length) {
        this.credits--;
        this.waiters.shift()!.resolve();
      }
    } else if (m.t === "cancel") {
      this.cancel(new GraftError("E_ABORTED", m.reason ?? "the reader cancelled the stream"));
    }
  };

  constructor(
    private readonly port: StreamPort,
    private readonly chunkSize: number,
  ) {
    port.addEventListener("message", this.listener);
    port.start?.();
  }

  private acquire(): Promise<void> {
    if (this.cancelled) return Promise.reject(this.cancelled);
    if (this.credits > 0) {
      this.credits--;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  async write(chunk: unknown): Promise<void> {
    for (const piece of pieces(chunk, this.chunkSize)) {
      await this.acquire();
      this.port.postMessage({ t: "chunk", data: piece.data }, piece.xs);
    }
  }

  end(): void {
    if (this.done || this.cancelled) return;
    this.done = true;
    this.port.postMessage({ t: "end" });
    this.detach();
  }

  error(reason: unknown): void {
    if (this.done || this.cancelled) return;
    this.done = true;
    this.port.postMessage({ t: "error", e: toWireError(reason) });
    this.detach();
  }

  cancel(e: GraftError): void {
    if (this.cancelled) return;
    this.cancelled = e;
    for (const w of this.waiters) w.reject(e);
    this.waiters = [];
    this.onCancel?.(e);
    this.detach();
    this.port.close();
  }

  private detach(): void {
    this.port.removeEventListener("message", this.listener);
  }
}

/**
 * Stream the contents of a readable into a port (the producing end). The other end
 * reads it with readableFromPort. Returns when the stream ended, failed or was cancelled.
 */
export async function pumpReadable(readable: ReadableStream, port: StreamPort, options: PortStreamOptions = {}): Promise<void> {
  const producer = new Producer(port, options.chunkSize ?? DEFAULT_CHUNK_SIZE);
  const reader = readable.getReader();
  producer.onCancel = (e) => {
    reader.cancel(e).catch(() => {});
  };
  const off = options.set?.add((e) => producer.cancel(e));
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await producer.write(value);
    }
    producer.end();
  } catch (error) {
    producer.error(error);
  } finally {
    off?.();
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
}

/** A writable whose chunks go into a port (the producing end of a writable that lives elsewhere). */
export function writableToPort(port: StreamPort, options: PortStreamOptions = {}): WritableStream {
  const producer = new Producer(port, options.chunkSize ?? DEFAULT_CHUNK_SIZE);
  const off = options.set?.add((e) => producer.cancel(e));
  return new WritableStream({
    write: (chunk) => producer.write(chunk),
    close: () => {
      off?.();
      producer.end();
    },
    abort: (reason) => {
      off?.();
      producer.error(reason ?? new GraftError("E_ABORTED", "the writer aborted the stream"));
    },
  });
}

/** The consuming end: a readable fed from a port, granting credit as it is read. */
export function readableFromPort(port: StreamPort, options: PortStreamOptions = {}): ReadableStream {
  const window = Math.max(1, options.window ?? DEFAULT_WINDOW);
  let outstanding = 0;
  let settled = false;
  let listener: ((event: { data: unknown }) => void) | undefined;
  let off: (() => void) | undefined;
  const settle = () => {
    if (settled) return;
    settled = true;
    if (listener) port.removeEventListener("message", listener);
    port.close();
    off?.();
  };
  return new ReadableStream(
    {
      start(controller) {
        off = options.set?.add((e) => {
          if (settled) return;
          settle();
          controller.error(e);
        });
        listener = (event) => {
          const m = event.data as Msg | null;
          if (!m || typeof m !== "object" || settled) return;
          if (m.t === "chunk") {
            outstanding = Math.max(0, outstanding - 1);
            controller.enqueue(m.data);
          } else if (m.t === "end") {
            settle();
            controller.close();
          } else if (m.t === "error") {
            settle();
            controller.error(fromWireError(m.e));
          }
        };
        port.addEventListener("message", listener);
        port.start?.();
      },
      pull(controller) {
        if (settled) return;
        const grant = (controller.desiredSize ?? 0) - outstanding;
        if (grant > 0) {
          outstanding += grant;
          port.postMessage({ t: "credit", n: grant });
        }
      },
      cancel(reason) {
        if (settled) return;
        port.postMessage({ t: "cancel", reason: reason instanceof Error ? reason.message : reason === undefined ? undefined : String(reason) });
        settle();
      },
    },
    new CountQueuingStrategy({ highWaterMark: window }),
  );
}

/** Pipe what arrives on a port into a writable (the consuming end of writableToPort). */
export function pipePortTo(port: StreamPort, writable: WritableStream, options: PortStreamOptions = {}): Promise<void> {
  return readableFromPort(port, options).pipeTo(writable);
}

// ---- Streams inside call arguments and results ----

const TAG = "__graftStream";
type Marker = { [TAG]: "r" | "w"; port: MessagePort };

const isMarker = (v: unknown): v is Marker =>
  typeof v === "object" && v !== null && ((v as Record<string, unknown>)[TAG] === "r" || (v as Record<string, unknown>)[TAG] === "w") && (v as Record<string, unknown>).port instanceof MessagePort;

const hasStreams = typeof ReadableStream === "function" && typeof WritableStream === "function";

/**
 * Replace ReadableStreams and WritableStreams found in value (top level, arrays and
 * plain objects, depth ≤ 8) by markers carrying a port, and start pumping them.
 * The ports are added to xs. Without stream support this is the identity.
 */
export function encodeStreams(value: unknown, xs: Transferable[], options: PortStreamOptions = {}): unknown {
  if (!hasStreams) return value;
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v !== "object" || v === null || depth > 8) return v;
    if (v instanceof ReadableStream) {
      const mc = new MessageChannel();
      xs.push(mc.port2);
      void pumpReadable(v, mc.port1, options);
      return { [TAG]: "r", port: mc.port2 } satisfies Marker;
    }
    if (v instanceof WritableStream) {
      const mc = new MessageChannel();
      xs.push(mc.port2);
      pipePortTo(mc.port1, v, options).catch(() => {});
      return { [TAG]: "w", port: mc.port2 } satisfies Marker;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const proto = Object.getPrototypeOf(v);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x, depth + 1);
      return out;
    }
    return v;
  };
  return walk(value, 0);
}

/** Turn stream markers back into streams on the receiving side. */
export function decodeStreams(value: unknown, options: PortStreamOptions = {}): unknown {
  if (!hasStreams) return value;
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v !== "object" || v === null || depth > 8) return v;
    if (isMarker(v)) {
      return v[TAG] === "r" ? readableFromPort(v.port, options) : writableToPort(v.port, options);
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const proto = Object.getPrototypeOf(v);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x, depth + 1);
      return out;
    }
    return v;
  };
  return walk(value, 0);
}
