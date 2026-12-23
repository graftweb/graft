/**
 * Types shared by the host and app SDKs for calls and events
 * (docs/design/04 §SDK.4.2, appendix §1–§2).
 */
import type { GraftError } from "./errors.js";
import type { Source } from "./source.js";

/** "host", an appId, or a specific instance of an app. */
export type Target = "host" | string | { app: string; instance: string };

export interface CallOptions {
  signal?: AbortSignal;
  /** Default 30 000; 0 = no timeout (the host may cap it). */
  timeoutMs?: number;
  transfer?: Transferable[];
  /** How long to wait for the target to register the method (start-up races). */
  waitForProviderMs?: number;
  /** Retries on E_DISCONNECTED only; for idempotent methods. */
  retry?: number;
}

/** The last argument of every method implementation. */
export interface CallContext {
  caller: Source;
  /** The calling app's version, when the caller is an app. */
  callerVersion?: string;
  signal: AbortSignal;
  /** Deadline on this document's performance.now() clock (Infinity when none). */
  deadline: number;
}

export interface EmitOptions {
  await?: boolean;
  cancelable?: boolean;
  timeoutMs?: number;
  transfer?: Transferable[];
  /** Timeout of each segment of subscribers, default 3000. */
  subscriberTimeoutMs?: number;
  /** A subscriber that throws or times out: skip it (default) or end the event. */
  onError?: "continue" | "abort";
  signal?: AbortSignal;
}

export type EmitErrors = { by: Source; error: GraftError }[];

export type EmitResult<P = unknown> =
  | { cancelled: false; payload: P; errors: EmitErrors }
  | { cancelled: true; payload: P; by: Source; reason?: string; errors: EmitErrors };

/** What a cancellation looks like: return ev.cancel(reason) from a handler. */
export interface Cancellation {
  readonly cancelled: true;
  readonly reason?: string;
}

/** The second argument of every event handler. */
export interface EventContext {
  source: Source;
  name: string;
  awaitable: boolean;
  cancelable: boolean;
  signal: AbortSignal;
  /** Only when cancelable: return its result to stop the chain. */
  cancel(reason?: string): Cancellation;
}

export type EventHandler<P = unknown> = (payload: P, ev: EventContext) => unknown;

export type SubscribeFrom = "host" | "*" | string | string[];

export interface SubscribeOptions {
  from?: SubscribeFrom;
  priority?: number;
  /** Opaque filter for host events that support targeted delivery. */
  filter?: unknown;
}

/** Call it to unsubscribe. */
export type Subscription = (() => void) & {
  /** Resolves once the host and the relevant sources know of the subscription. */
  subscribed: Promise<void>;
  onRevoked(fn: (error: GraftError) => void): void;
};
