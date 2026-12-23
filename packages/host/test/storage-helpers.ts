import { isTransferred, type Source, type SubscribeOptions, type Subscription } from "@graftweb/protocol";
import type { StorageEndpoint } from "@graftweb/app/storage";
import type { StorageRouter } from "../src/storage/service.js";

type Sub = { source: Source; name: string; handler: (p: unknown, ev: unknown) => unknown; filter: unknown };

/** A stand-in for the host router: methods with caller context, host events with targeted delivery. */
export class FakeRouter implements StorageRouter {
  readonly methods = new Map<string, (...args: any[]) => unknown>();
  readonly events = new Map<string, { match?: (filter: unknown, payload: unknown, sub: { source: Source }) => boolean }>();
  readonly subs = new Set<Sub>();

  expose(name: string, fn: (...args: any[]) => unknown) {
    this.methods.set(name, fn);
  }
  defineEvent(name: string, options: { match?: (filter: unknown, payload: unknown, sub: { source: Source }) => boolean }) {
    this.events.set(name, options);
  }
  emit(name: string, payload: unknown, options: { to?: string | string[] } = {}) {
    const def = this.events.get(name);
    const to = options.to === undefined ? undefined : ([] as string[]).concat(options.to);
    for (const s of this.subs) {
      if (s.name !== name) continue;
      if (to && !(s.source.kind === "app" && (to.includes(s.source.instanceId) || to.includes(s.source.appId)))) continue;
      if (def?.match && !def.match(s.filter, payload, { source: s.source })) continue;
      s.handler(structuredClone(payload), {});
    }
  }

  endpoint(source: Source): StorageEndpoint {
    return {
      call: async (_target, method, ...args) => {
        const fn = this.methods.get(method);
        if (!fn) throw new Error(`no method ${method}`);
        const r = await fn(...args, { caller: source, signal: new AbortController().signal, deadline: Infinity });
        return isTransferred(r) ? r.value : r;
      },
      on: (name: string, handler: (p: unknown, ev: unknown) => unknown, options?: SubscribeOptions): Subscription => {
        const sub: Sub = { source, name, handler, filter: options?.filter };
        this.subs.add(sub);
        return Object.assign(() => void this.subs.delete(sub), { subscribed: Promise.resolve(), onRevoked: () => undefined });
      },
    };
  }
}

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

export function app(appId: string, instanceId = `${appId}#1`): Source {
  return { kind: "app", appId, instanceId };
}
