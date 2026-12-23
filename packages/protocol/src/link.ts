/**
 * A message link over a MessagePort: sends port messages with their transfer lists,
 * batches small control messages within a task (docs/design/02 §9.3), and unpacks
 * batches on receipt. Used by both the host router and the app endpoint.
 */
import { GraftError } from "./errors.js";
import type { PortMessage } from "./wire.js";

/** The subset of MessagePort the link needs (browser and Node ports both fit). */
export interface PortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  start?(): void;
  close(): void;
}

/** Message types that carry no user data and may wait for the end of the task. */
const BATCHABLE = new Set<PortMessage["t"]>(["reg", "unreg", "decl", "sub", "unsub", "interest", "cancel", "revoke", "pong", "ping", "appready"]);
const MAX_BATCH = 256;

export class Link {
  private queue: PortMessage[] = [];
  private scheduled = false;
  private closed = false;
  private readonly listener: (event: { data: unknown }) => void;
  /** Whether the other side understands batch messages. */
  batching: boolean;

  private readonly onSendError: ((message: PortMessage, error: GraftError) => void) | undefined;
  /** Sees every message sent (tools: traces). */
  onSend: ((message: PortMessage) => void) | undefined;

  constructor(
    readonly port: PortLike,
    private readonly onMessage: (message: unknown) => void,
    options: { batching?: boolean; onSendError?: (message: PortMessage, error: GraftError) => void } = {},
  ) {
    this.batching = options.batching ?? true;
    this.onSendError = options.onSendError;
    this.listener = (event) => {
      if (this.closed) return;
      const data = event.data as { t?: unknown; ms?: unknown } | null;
      if (data && data.t === "batch" && Array.isArray(data.ms)) {
        for (const m of data.ms) this.onMessage(m);
      } else {
        this.onMessage(data);
      }
    };
    port.addEventListener("message", this.listener);
    port.start?.();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Send a message. Messages with user data go out at once so that a value that cannot
   * be cloned fails here, as E_SERIALIZE; control messages are batched. With batch, a
   * message with user data and no transfers is batched too (fire-and-forget deliveries):
   * if it cannot be cloned, it is dropped at the flush and reported to onSendError.
   */
  send(message: PortMessage, transfer?: Transferable[], batch = false): void {
    if (this.closed) return;
    this.onSend?.(message);
    if (this.batching && !transfer?.length && (batch || BATCHABLE.has(message.t))) {
      this.queue.push(message);
      if (!this.scheduled) {
        this.scheduled = true;
        queueMicrotask(() => this.flush());
      }
      return;
    }
    this.flush();
    try {
      this.port.postMessage(message, transfer ?? []);
    } catch (error) {
      throw serializeError(error);
    }
  }

  /** Send queued control messages now. */
  flush(): void {
    this.scheduled = false;
    if (this.closed || this.queue.length === 0) return;
    const queued = this.queue;
    this.queue = [];
    for (let i = 0; i < queued.length; i += MAX_BATCH) {
      const chunk = queued.slice(i, i + MAX_BATCH);
      try {
        this.port.postMessage(chunk.length === 1 ? chunk[0] : { t: "batch", ms: chunk });
      } catch {
        // One of them cannot be cloned: send them one by one, drop and report that one.
        for (const m of chunk) {
          try {
            this.port.postMessage(m);
          } catch (error) {
            this.onSendError?.(m, serializeError(error));
          }
        }
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.flush();
    this.closed = true;
    this.port.removeEventListener("message", this.listener);
    this.port.close();
  }
}

export function serializeError(error: unknown): GraftError {
  if (error instanceof GraftError) return error;
  const name = (error as { name?: unknown } | null)?.name;
  const message = error instanceof Error ? error.message : String(error);
  if (name === "DataCloneError") {
    return new GraftError("E_SERIALIZE", message, {
      hint: "Arguments, results and payloads must be structured-cloneable: no functions, DOM nodes or class instances with behavior.",
    });
  }
  return new GraftError("E_SERIALIZE", message);
}
