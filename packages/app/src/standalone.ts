import { GraftError, contextAt, type ContextPosition, type Contract, type EmitResult, type EventContext, type EventHandler, type MethodRef, type Subscription, type Target } from "@graftweb/protocol";
import { checkedImpl } from "./checked.js";
import type { AppEndpoint, CallScope, ExposeOptions, MethodImpl, Unsubscribe } from "./deps.js";
import { makeRemote } from "./remote.js";

/**
 * An endpoint for an app opened outside a host (its dev server, a preview): its own methods and
 * events work locally; host methods fail with E_NOT_FOUND_METHOD (docs/design/04 §SDK.4.1).
 */
export function createStandaloneEndpoint(opts: { appId?: string; context?: Record<string, unknown> } = {}): AppEndpoint {
  const appId = opts.appId ?? "standalone";
  const self = { kind: "app" as const, appId, instanceId: "standalone" };
  const methods = new Map<string, MethodImpl>();
  const subs = new Map<string, Set<EventHandler>>();

  const call = async (target: Target, method: string, ...args: unknown[]): Promise<unknown> => {
    const local = target === appId || (typeof target === "object" && target.app === appId);
    const fn = local ? methods.get(method) : undefined;
    if (!fn) {
      throw new GraftError("E_NOT_FOUND_METHOD", "no method " + method + " on " + (typeof target === "string" ? target : target.app), {
        hint: "The app runs outside a Graft host (standalone): only its own methods can be called.",
      });
    }
    return fn(...args, { caller: self, signal: new AbortController().signal, deadline: Infinity });
  };

  const emit = (event: string, payload?: unknown, o: { await?: boolean; cancelable?: boolean } = {}): Promise<EmitResult> | void => {
    const run = async (): Promise<EmitResult> => {
      let p = payload;
      for (const fn of [...(subs.get(event) ?? [])]) {
        let cancelled: { reason?: string } | undefined;
        const ev: EventContext = {
          source: self,
          name: event,
          awaitable: !!o.await,
          cancelable: !!o.cancelable,
          signal: new AbortController().signal,
          cancel(reason?: string) {
            if (!o.cancelable) throw new GraftError("E_SERIALIZE", "event " + event + " is not cancelable");
            cancelled = reason === undefined ? {} : { reason };
            return reason === undefined ? { cancelled: true } : { cancelled: true, reason };
          },
        };
        const r = await fn(p, ev);
        if (cancelled) return { cancelled: true, payload: p, by: self, ...cancelled, errors: [] };
        if (o.await && r !== undefined) p = r;
      }
      return { cancelled: false, payload: p, errors: [] };
    };
    if (o.await) return run();
    void run().catch(() => {});
  };

  const scope = (): CallScope => ({
    call,
    remote: ((target: Target, contract?: Contract) => makeRemote((m, a) => call(target, m, ...a), contract)) as CallScope["remote"],
    emit: emit as CallScope["emit"],
  });

  const endpoint: AppEndpoint = {
    instanceId: "standalone",
    appId,
    docSeq: 0,
    host: { origin: "", caps: [] },
    context: { appId, instanceId: "standalone", route: typeof location === "undefined" ? "/" : location.pathname, ...(opts.context ?? {}) },
    ...scope(),
    with: () => scope(),
    expose: ((name: string | Contract, fn: unknown, o?: ExposeOptions): Unsubscribe => {
      const at = o?.context;
      if (typeof name !== "string") {
        const impl = fn as Record<string, MethodImpl>;
        const names = Object.entries(name.methods as Record<string, MethodRef>).map(([k, ref]) => {
          methods.set(ref.name, checkedImpl(ref, impl[k] as MethodImpl, at));
          return ref.name;
        });
        return () => names.forEach((n) => methods.delete(n));
      }
      methods.set(name, contextAt(fn as MethodImpl, at));
      return () => methods.delete(name);
    }) as AppEndpoint["expose"],
    on(event, fn) {
      let set = subs.get(event);
      if (!set) subs.set(event, (set = new Set()));
      set.add(fn);
      const off = () => set.delete(fn);
      return Object.assign(off, { subscribed: Promise.resolve(), onRevoked() {} }) as Subscription;
    },
    declareEvent() {},
    requestPort: () => Promise.reject(new GraftError("E_TARGET_UNAVAILABLE", "no host (standalone)")),
    ready() {},
    onState(fn) {
      queueMicrotask(() => fn("ready"));
      return () => {};
    },
    close() {
      methods.clear();
      subs.clear();
    },
  };
  return endpoint;
}
