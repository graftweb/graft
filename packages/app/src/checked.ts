import { contextAt, type ContextPosition, type MethodRef, type StandardSchemaV1 } from "@graftweb/protocol";
import type { MethodImpl } from "./deps.js";

// The checks are loaded on first use: apps whose contracts have no schemas never fetch them.
const check = (ref: MethodRef, what: "args" | "result", s: readonly StandardSchemaV1[], v: unknown[]) =>
  import("./schemas.js").then((m) => m.checkSchemas(ref.name, what, s, v));

/**
 * The implementation of a contract method, called as fn(...args, ctx), for one that takes ctx at the given position.
 * With args schemas, it checks the arguments first; those left out are undefined up to the schemas' number, so that
 * ctx comes where ImplOf puts it.
 */
export const checkedImpl = (ref: MethodRef, f: MethodImpl, at?: ContextPosition): MethodImpl => {
  const s = ref.options.args;
  const g = contextAt(f, at);
  return s ? async (...a: unknown[]) => { const ctx = a.pop(); return g(...(await check(ref, "args", s, a)), ctx); } : g;
};

/** A call's result, checked against the contract's result schema. */
export const checkedResult = (ref: MethodRef | undefined, p: Promise<unknown>): Promise<unknown> => {
  const s = ref?.options.returns;
  return s ? p.then((v) => check(ref, "result", [s], [v])).then((r) => r[0]) : p;
};
