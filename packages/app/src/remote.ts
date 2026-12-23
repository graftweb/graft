import { isContract, type CallOptions } from "@graftweb/protocol";

export type CallFn = (method: string, args: unknown[], opts: CallOptions) => Promise<unknown>;

/** Proxy whose methods call through; .with(opts) binds call options (appendix §1). */
export function makeRemote(call: CallFn, contract?: unknown): unknown {
  const refs = isContract(contract) ? (contract.methods as Record<string, { name: string }>) : undefined;
  const cache = new Map<string, unknown>();
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (typeof prop !== "string" || prop === "then") return undefined;
        let m = cache.get(prop);
        if (!m) {
          const name = refs ? refs[prop]?.name : prop;
          if (name === undefined) return undefined;
          const fn = (...args: unknown[]) => call(name, args, {});
          fn.with = (opts: CallOptions) => (...args: unknown[]) => call(name, args, opts);
          cache.set(prop, (m = fn));
        }
        return m;
      },
    },
  );
}
