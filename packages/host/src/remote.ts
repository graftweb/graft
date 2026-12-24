import { isContract, type CallOptions, type Contract, type MethodRef, type RemoteMethod, type RemoteOf } from "@graftweb/protocol";
import { checkedResult } from "./checked.js";

/** A remote without a contract: any property is a method of that name. */
export type DynamicRemote = Record<string, RemoteMethod<(...args: any[]) => any>>;
export type Remote<C> = C extends Contract ? RemoteOf<C> : DynamicRemote;

export type CallFn = (method: string, args: unknown[], opts: CallOptions) => Promise<unknown>;

/** Proxy whose methods call through; .with(opts) binds call options (appendix §1). */
export function makeRemote<C>(call: CallFn, contract?: C): Remote<C> {
  const refs = isContract(contract) ? (contract.methods as Record<string, MethodRef>) : undefined;
  const cache = new Map<string, unknown>();
  return new Proxy({} as Remote<C>, {
    get(_t, prop) {
      if (typeof prop !== "string" || prop === "then") return undefined; // not a thenable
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
  });
}
