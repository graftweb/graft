import { isContract, type CallOptions, type MethodRef } from "@graftweb/protocol";
import { checkedResult } from "./checked.js";

export type CallFn = (method: string, args: unknown[], opts: CallOptions) => Promise<unknown>;

/** Proxy whose methods call through; .with(opts) binds call options (appendix §1). */
export function makeRemote(call: CallFn, contract?: unknown): unknown {
  const refs = isContract(contract) ? (contract.methods as Record<string, MethodRef>) : undefined;
  const cache = new Map<string, unknown>();
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (typeof prop !== "string" || prop === "then") return undefined;
        let m = cache.get(prop);
        if (!m) {
          const ref = refs?.[prop];
          const name = refs ? ref?.name : prop;
          if (name === undefined) return undefined;
          const fn = (...args: unknown[]) => checkedResult(ref, call(name, args, {}));
          fn.with = (opts: CallOptions) => (...args: unknown[]) => checkedResult(ref, call(name, args, opts));
          cache.set(prop, (m = fn));
        }
        return m;
      },
    },
  );
}
