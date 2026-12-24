import { checkSchemas, type MethodRef } from "@graftweb/protocol";
import type { MethodImpl } from "./deps.js";

/** The implementation of a contract method, which checks its arguments against the contract's schemas first. */
export function checkedImpl(ref: MethodRef, f: MethodImpl): MethodImpl {
  const s = ref.options.args;
  if (!s) return f;
  return async (...a: unknown[]) => {
    const ctx = a.pop();
    return f(...(await checkSchemas(ref.name, "args", s, a)), ctx);
  };
}

/** A call's result, checked against the contract's result schema. */
export function checkedResult(ref: MethodRef | undefined, p: Promise<unknown>): Promise<unknown> {
  const s = ref?.options.returns;
  return s ? p.then(async (v) => (await checkSchemas(ref.name, "result", [s], [v]))[0]) : p;
}
