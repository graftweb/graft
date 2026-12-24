import type { MethodRef, StandardSchemaV1 } from "@graftweb/protocol";
import type { MethodImpl } from "./deps.js";

// The checks are loaded on first use: apps whose contracts have no schemas never fetch them.
const check = (ref: MethodRef, what: "args" | "result", s: readonly StandardSchemaV1[], v: unknown[]) =>
  import("./schemas.js").then((m) => m.checkSchemas(ref.name, what, s, v));

/** The implementation of a contract method, which checks its arguments against the contract's schemas first. */
export const checkedImpl = (ref: MethodRef, f: MethodImpl): MethodImpl => {
  const s = ref.options.args;
  return s ? async (...a: unknown[]) => { const ctx = a.pop(); return f(...(await check(ref, "args", s, a)), ctx); } : f;
};

/** A call's result, checked against the contract's result schema. */
export const checkedResult = (ref: MethodRef | undefined, p: Promise<unknown>): Promise<unknown> => {
  const s = ref?.options.returns;
  return s ? p.then((v) => check(ref, "result", [s], [v])).then((r) => r[0]) : p;
};
