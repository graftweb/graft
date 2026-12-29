import { checkSchemas, contextAt, type ContextPosition, type MethodRef } from "@graftweb/protocol";
import type { MethodImpl } from "./deps.js";

/**
 * The implementation of a contract method, called as fn(...args, ctx), for one that takes ctx at the given position.
 * With args schemas, it checks the arguments first; those left out are undefined up to the schemas' number, so that
 * ctx comes where ImplOf puts it.
 */
export function checkedImpl(ref: MethodRef, f: MethodImpl, at?: ContextPosition): MethodImpl {
  const s = ref.options.args;
  const g = contextAt(f, at);
  if (!s) return g;
  return async (...a: unknown[]) => {
    const ctx = a.pop();
    return g(...(await checkSchemas(ref.name, "args", s, a)), ctx);
  };
}

/** A call's result, checked against the contract's result schema. */
export function checkedResult(ref: MethodRef | undefined, p: Promise<unknown>): Promise<unknown> {
  const s = ref?.options.returns;
  return s ? p.then(async (v) => (await checkSchemas(ref.name, "result", [s], [v]))[0]) : p;
}
