import { GraftError } from "./errors.js";
import type { StandardSchemaV1 } from "./contract.js";

/** One failed check: which value ("args[0]", "result"), the schema's message and where in the value. */
export interface SchemaIssue {
  at: string;
  message: string;
  path?: Array<string | number>;
}

/**
 * Checks values against a contract method's Standard Schemas (an undefined schema checks nothing), waiting for
 * asynchronous ones. Resolves to the schemas' outputs, with values left out as undefined up to the schemas' number;
 * rejects with E_SERIALIZE and detail.issues when any fails.
 */
export async function checkSchemas(
  method: string,
  what: "args" | "result",
  schemas: readonly (StandardSchemaV1 | undefined)[],
  values: readonly unknown[],
): Promise<unknown[]> {
  const out = [...values];
  const issues: SchemaIssue[] = [];
  for (let i = 0; i < schemas.length; i++) {
    const schema = schemas[i];
    if (!schema) {
      out[i] = values[i];
      continue;
    }
    const r = await schema["~standard"].validate(values[i]);
    if (!r.issues) { out[i] = r.value; continue; }
    for (const issue of r.issues) {
      const one: SchemaIssue = { at: what === "args" ? "args[" + i + "]" : "result", message: issue.message };
      if (issue.path?.length) {
        one.path = issue.path.map((p) => {
          const k = typeof p === "object" && p !== null ? (p as { key: PropertyKey }).key : p;
          return typeof k === "number" ? k : String(k);
        });
      }
      issues.push(one);
    }
  }
  if (issues.length) {
    throw new GraftError("E_SERIALIZE", what === "args" ? "the arguments of '" + method + "' do not match the contract" : "the result of '" + method + "' does not match the contract", {
      detail: { issues },
      hint: "detail.issues says which value failed its schema and why.",
    });
  }
  return out;
}
