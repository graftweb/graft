/**
 * Awaited events on the app side (docs/design/02 §6.3): handlers run one after another,
 * each with a signal, a timeout and cancel(). Loaded the first time an awaited event is
 * emitted or delivered. It imports no code (types only): the endpoint passes what it
 * needs, so that loading it adds no chunk shared with the core.
 */
import type { Cancellation, EmitResult, EventContext, GraftError, Source, fromWireError, isTransferred, toWireError } from "@graftweb/protocol";
import type { LocalSub } from "./endpoint.js";

export interface AwaitedDeps {
  GraftError: typeof GraftError;
  toWireError: typeof toWireError;
  fromWireError: typeof fromWireError;
  isTransferred: typeof isTransferred;
  abortError(signal: AbortSignal): GraftError;
}

const CANCEL = Symbol("graft.cancel");
type CancelMark = Cancellation & { [CANCEL]: true };

/**
 * Handlers of an awaited event in order: each gets the payload the previous one left
 * (a returned value, or the one changed in place); a cancellation ends the chain; errors
 * are collected (or, with stopOnError, thrown).
 */
export async function chain(d: AwaitedDeps, subs: LocalSub[], payload: unknown, source: Source, name: string, cancelable: boolean, timeoutMs: number | undefined, signal: AbortSignal | undefined, stopOnError = false) {
  let value = payload;
  let xs: Transferable[] = [];
  const errs: { sid: number; e: ReturnType<typeof toWireError> }[] = [];
  for (const s of subs) {
    if (signal?.aborted) throw d.abortError(signal);
    try {
      let r = await invoke(d, s, value, source, name, cancelable, timeoutMs, signal);
      if (signal?.aborted) throw d.abortError(signal);
      if (typeof r === "object" && r !== null && (r as Record<symbol, unknown>)[CANCEL]) return { value, xs, errs, cancel: r as Cancellation };
      if (d.isTransferred(r)) {
        xs = [...r.list];
        r = r.value;
      }
      if (r !== undefined) value = r;
    } catch (error) {
      if (signal?.aborted || stopOnError) throw error;
      errs.push({ sid: s.sid, e: d.toWireError(error) });
    }
  }
  return { value, xs, errs, cancel: undefined };
}

/** An awaited event nobody else listens to: the chain of this document's own handlers. */
export async function emitLocally(d: AwaitedDeps, subs: LocalSub[], payload: unknown, self: Source, name: string, cancelable: boolean, timeoutMs: number, signal: AbortSignal | undefined, stopOnError: boolean): Promise<EmitResult> {
  const r = await chain(d, subs, payload, self, name, cancelable, timeoutMs, signal, stopOnError);
  const errors = r.errs.map((x) => ({ by: self, error: d.fromWireError(x.e) }));
  if (!r.cancel) return { cancelled: false, payload: r.value, errors };
  const out: EmitResult = { cancelled: true, payload: r.value, by: self, errors };
  if (r.cancel.reason !== undefined) out.reason = r.cancel.reason;
  return out;
}

/** Run one handler; resolves to its result (new payload, a cancellation, or undefined). */
function invoke(d: AwaitedDeps, s: LocalSub, payload: unknown, source: Source, name: string, cancelable: boolean, timeoutMs: number | undefined, parent?: AbortSignal): Promise<unknown> {
  const controller = new AbortController();
  const onParent = () => controller.abort(parent!.reason);
  parent?.addEventListener("abort", onParent, { once: true });
  const ev: EventContext = {
    source,
    name,
    awaitable: true,
    cancelable,
    signal: controller.signal,
    cancel: (reason?: string): Cancellation => {
      if (!cancelable) throw new d.GraftError("E_ABORTED", `event '${name}' is not cancelable`);
      const mark = { cancelled: true as const, [CANCEL]: true as const } as CancelMark;
      if (reason !== undefined) (mark as { reason?: string }).reason = reason;
      return mark;
    },
  };
  const run = Promise.resolve().then(() => s.fn(payload, ev));
  if (!timeoutMs) return run.finally(() => parent?.removeEventListener("abort", onParent));
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const e = new d.GraftError("E_TIMEOUT", `subscriber of '${name}' timed out after ${timeoutMs} ms`);
      controller.abort(e);
      reject(e);
    }, timeoutMs);
  });
  return Promise.race([run, timeout]).finally(() => {
    clearTimeout(timer);
    parent?.removeEventListener("abort", onParent);
  });
}
