/**
 * Zero-copy transfer markers (docs/design/02 §5.3). transfer(value, list) marks a value
 * whose transferables move to the other side instead of being cloned; without list,
 * the transferables are collected from value.
 */

const MARK = Symbol.for("graft.transfer");

export interface Transferred<T = unknown> {
  readonly [MARK]: true;
  readonly value: T;
  readonly list: readonly Transferable[];
}

/**
 * In a contract, Transfer<T> marks a parameter or result that may be sent with
 * transfer(): the sender passes either a T (cloned) or transfer(t) (moved); the
 * receiver always gets a T.
 */
export type Transfer<T> = T | Transferred<T>;
/** What the receiver of a Transfer<T> sees. */
export type Untransfer<T> = T extends Transferred<infer U> ? U : T;

export function transfer<T>(value: T, list?: readonly Transferable[]): Transferred<T> {
  return { [MARK]: true, value, list: list ?? collectTransferables(value) };
}

export function isTransferred(value: unknown): value is Transferred {
  return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[MARK] === true;
}

/**
 * Replace transfer() markers in a list of values (arguments, or [result]) by their
 * values, and gather the transfer list. Only top-level markers are unwrapped.
 */
export function unwrapTransfers(values: readonly unknown[], extra?: readonly Transferable[]): { values: unknown[]; xs: Transferable[] } {
  const xs = new Set<Transferable>(extra ?? []);
  const out = values.map((v) => {
    if (!isTransferred(v)) return v;
    for (const t of v.list) xs.add(t);
    return v.value;
  });
  return { values: out, xs: [...xs] };
}

const g = globalThis as Record<string, unknown>;
const TRANSFERABLE_CTORS = [
  "ArrayBuffer",
  "MessagePort",
  "ImageBitmap",
  "OffscreenCanvas",
  "ReadableStream",
  "WritableStream",
  "TransformStream",
  "VideoFrame",
  "AudioData",
  "RTCDataChannel",
]
  .map((name) => g[name])
  .filter((c): c is new (...a: never[]) => unknown => typeof c === "function");

function isTransferable(value: object): boolean {
  if (value instanceof ArrayBuffer) return true;
  for (const C of TRANSFERABLE_CTORS) if (value instanceof C) return true;
  return false;
}

/**
 * Find transferables inside value: ArrayBuffers (also behind typed arrays and DataViews),
 * ports, streams, bitmaps. Walks plain objects, arrays, Maps and Sets; stops at depth 32.
 * SharedArrayBuffers are never transferred.
 */
export function collectTransferables(value: unknown): Transferable[] {
  const found = new Set<Transferable>();
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number): void => {
    if (typeof v !== "object" || v === null || depth > 32 || seen.has(v)) return;
    seen.add(v);
    if (ArrayBuffer.isView(v)) {
      if (v.buffer instanceof ArrayBuffer) found.add(v.buffer);
      return;
    }
    if (isTransferable(v)) {
      found.add(v as Transferable);
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
    } else if (v instanceof Map) {
      for (const [k, x] of v) {
        walk(k, depth + 1);
        walk(x, depth + 1);
      }
    } else if (v instanceof Set) {
      for (const x of v) walk(x, depth + 1);
    } else if (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null) {
      for (const x of Object.values(v)) walk(x, depth + 1);
    }
  };
  walk(value, 0);
  return [...found];
}

/**
 * MessagePorts inside value (same walk as collectTransferables). A port cannot be
 * cloned, only transferred, so senders always add these to the transfer list.
 */
export function collectPorts(value: unknown): MessagePort[] {
  if (typeof MessagePort !== "function") return [];
  return collectTransferables(value).filter((t): t is MessagePort => t instanceof MessagePort);
}

/** xs plus the ports found in values, without duplicates. */
export function withPorts(values: readonly unknown[], xs: readonly Transferable[]): Transferable[] {
  const out = new Set<Transferable>(xs);
  for (const v of values) for (const p of collectPorts(v)) out.add(p);
  return [...out];
}
