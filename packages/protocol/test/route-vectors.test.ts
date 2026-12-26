import { describe, expect, test } from "vitest";
import { resolveRoute } from "../src/manifest/index.js";
import { validateManifest } from "../src/manifest/validate.js";
import type { CompiledRoutes, RouteResult } from "../src/manifest/index.js";
import vectors from "./route-vectors.json";
import compiledVectors from "./route-vectors.compiled.json";

// The same vectors drive every implementation of the routing rules (docs/design/01 §5.4, §10.2): the service
// worker's (this one) and native runtimes' (the Rust tests of packages/host-tauri/tauri-plugin read this file too).
interface Vector {
  name: string;
  routes: Record<string, unknown>;
  files: string[];
  cases: { path: string; navigate: boolean; expect: RouteResult }[];
}

const compile = (v: Vector): CompiledRoutes => {
  const r = validateManifest({ graft: 1, id: "com.vectors.app", version: "1.0.0", routes: v.routes }, { files: v.files });
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.manifest.routes;
};

describe("route vectors", () => {
  test("the compiled vectors file is current (native runtimes test against it)", () => {
    const compiled = (vectors as Vector[]).map((v) => ({ ...v, compiled: compile(v) }));
    expect(JSON.parse(JSON.stringify(compiled))).toEqual(compiledVectors);
  });
  for (const v of vectors as Vector[]) {
    test(v.name, () => {
      const routes = compile(v);
      const files = { has: (p: string) => v.files.includes(p) };
      for (const c of v.cases) expect([c.path, resolveRoute(routes, files, c.path, c.navigate)]).toEqual([c.path, c.expect]);
    });
  }
});
