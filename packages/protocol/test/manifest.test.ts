import { describe, expect, test } from "vitest";
import { decodePathname, globToRegExpSource, LEGACY_MANIFEST_SCHEMA_URLS, MANIFEST_SCHEMA_URL, parseSize, resolveRoute } from "../src/manifest/index.js";
import { compiledPatternProblem, manifestSchema, patternProblem, validateManifest } from "../src/manifest/validate.js";
import { compileRewriteSource } from "../src/manifest/routes.js";
import compiledVectors from "./route-vectors.compiled.json";
import type { CompiledRoutes } from "../src/manifest/index.js";

const ok = (input: unknown, files?: string[]) => {
  const r = validateManifest(input, files ? { files } : {});
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.manifest;
};
const codes = (input: unknown, files?: string[]) => validateManifest(input, files ? { files } : {}).issues.map((i) => i.path + ":" + i.code);

describe("parseSize", () => {
  test("numbers, units and spaces", () => {
    expect(parseSize(1024)).toBe(1024);
    expect(parseSize("200MB")).toBe(200e6);
    expect(parseSize(" 1.5 GiB ")).toBe(1.5 * 1024 ** 3);
    expect(parseSize("12 parsecs")).toBeNull();
    expect(parseSize(-1)).toBeNull();
  });
  test("a long run of spaces is rejected at once", () => {
    const t = performance.now();
    expect(parseSize("0" + " ".repeat(100_000) + "x")).toBeNull();
    expect(parseSize(" ".repeat(100_000) + "1" + " ".repeat(100_000))).toBe(1);
    expect(performance.now() - t).toBeLessThan(200);
  });
});

describe("validateManifest", () => {
  test("minimal manifest gets every default", () => {
    const m = ok({ graft: 1, id: "com.acme.app", version: "1.0.0" }, ["/index.html"]);
    expect(m.name).toBe("com.acme.app");
    expect(m.entry).toBe("/index.html");
    expect(m.routes).toMatchObject({ mode: "spa", fallback: "/index.html", cleanUrls: true, trailingSlash: "auto", rewrites: [] });
    expect(m.permissions).toEqual({ browser: [], popups: true, downloads: true, forms: true, modals: true });
    expect(m.diagnostics).toEqual({ errors: true, console: false, early: false });
    expect(m.activation).toBe("on-open");
    expect(m.update).toBe("prompt");
    expect(m.isolation).toBe("app");
    expect(m.instances.multiple).toBe(true);
  });

  test("ids", () => {
    expect(codes({ graft: 1, id: "Com.Acme", version: "1.0.0" })).toContain("id:id");
    expect(codes({ graft: 1, id: "ab", version: "1.0.0" })).toContain("id:id");
    expect(codes({ graft: 1, id: "com.acme--x", version: "1.0.0" })).toContain("id:id");
    expect(codes({ graft: 1, id: "-com.acme", version: "1.0.0" })).toContain("id:id");
    expect(codes({ graft: 1, id: "com.acme", version: "1.0" })).toContain("version:version");
    expect(codes({ graft: 2, id: "com.acme", version: "1.0.0" })).toContain("graft:graft");
  });

  test("missing entry and named files", () => {
    expect(codes({ graft: 1, id: "com.acme", version: "1.0.0" }, ["/a.html"])).toContain("entry:missing-file");
    expect(codes({ graft: 1, id: "com.acme", version: "1.0.0", icon: "/i.svg" }, ["/index.html"])).toContain("icon:missing-file");
  });

  test("unknown fields are warnings and kept", () => {
    const r = validateManifest({ graft: 1, id: "com.acme", version: "1.0.0", future: { x: 1 } });
    expect(r.ok).toBe(true);
    expect(r.issues[0]).toMatchObject({ severity: "warning", code: "unknown-field" });
    if (r.ok) expect(r.manifest.extra).toEqual({ future: { x: 1 } });
  });

  test("extensions: namespaces of platform metadata, kept as given without warnings", () => {
    const extensions = { bizsnap: { widget: { w: 2, h: 1 } }, "com.acme.portal": ["x"] };
    const r = validateManifest({ graft: 1, id: "com.acme", version: "1.0.0", extensions });
    expect(r.issues).toEqual([]);
    expect(r.ok && r.manifest.extensions).toEqual(extensions);
    expect(r.ok && r.manifest.extra).toEqual({});
    const none = validateManifest({ graft: 1, id: "com.acme", version: "1.0.0" });
    expect(none.ok && none.manifest.extensions).toEqual({});
    expect(codes({ graft: 1, id: "com.acme", version: "1.0.0", extensions: [] })).toContain("extensions:type");
    for (const k of ["BizSnap", "x_y", ".a", "a..b", "a".repeat(129)]) {
      expect(codes({ graft: 1, id: "com.acme", version: "1.0.0", extensions: { [k]: 1 } })).toContain("extensions." + k + ":extension-name");
    }
  });

  test("$schema: the current URL is the schema's $id; former URLs are accepted with a warning", () => {
    expect(manifestSchema.$id).toBe(MANIFEST_SCHEMA_URL);
    expect(validateManifest({ $schema: MANIFEST_SCHEMA_URL, graft: 1, id: "com.acme", version: "1.0.0" }).issues).toEqual([]);
    for (const url of LEGACY_MANIFEST_SCHEMA_URLS) {
      const r = validateManifest({ $schema: url, graft: 1, id: "com.acme", version: "1.0.0" });
      expect(r.ok).toBe(true);
      expect(r.issues).toEqual([expect.objectContaining({ severity: "warning", path: "$schema", code: "schema-url" })]);
    }
  });

  test("headers: only allowed ones are kept", () => {
    const r = validateManifest({
      graft: 1, id: "com.acme", version: "1.0.0",
      headers: [{ source: "/**/*.wasm", headers: { "Content-Type": "application/wasm", "Content-Security-Policy": "x" } }],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.manifest.headers).toEqual([{ source: globToRegExpSource("/**/*.wasm"), headers: { "content-type": "application/wasm" } }]);
    expect(r.issues.map((i) => i.code)).toEqual(["header-not-allowed"]);
  });

  test("storage, exports, diagnostics", () => {
    const m = ok({
      graft: 1, id: "com.acme", version: "1.0.0",
      storage: { shared: [{ name: "acme.crm/contacts", access: "rw" }, { name: "acme.crm/x" }], quota: "200MB" },
      exports: { methods: ["approval.submit"] }, uses: { methods: ["crm.*"] }, diagnostics: false,
    });
    expect(m.storage).toEqual({ shared: [{ name: "acme.crm/contacts", access: "rw" }, { name: "acme.crm/x", access: "r" }], quota: 200e6 });
    expect(m.exports.methods).toEqual(["approval.submit"]);
    expect(m.uses.methods).toEqual(["crm.*"]);
    expect(m.diagnostics).toEqual({ errors: false, console: false, early: false });
    expect(codes({ graft: 1, id: "com.acme", version: "1.0.0", storage: { shared: [{ name: "invoices" }] } })).toContain("storage.shared.0.name:shared-name");
    expect(codes({ graft: 1, id: "com.acme", version: "1.0.0", exports: { methods: ["graft.x"] } })).toContain("exports:reserved");
  });

  test("rewrite destinations must use defined params", () => {
    expect(codes({ graft: 1, id: "com.acme", version: "1.0.0", routes: { rewrites: [{ source: "/a/:x", destination: "/b/:y" }] } }))
      .toContain("routes.rewrites.0.destination:param");
  });
});

describe("path pattern limits", () => {
  const base = { graft: 1, id: "com.acme", version: "1.0.0" };
  const accepted = ["/assets/**", "/**/*.js", "/**/*.min.*", "/**/a*b*c", "/a**b", "/x/?/*.d"];
  const rejected = ["/*a*a*b", "/**a**a**b", "/**/**/**b", "/" + "a".repeat(256)];

  test("globs and rewrite sources that could backtrack for long are rejected", () => {
    for (const g of accepted) expect(codes({ ...base, routes: { exclude: [g] }, headers: [{ source: g, headers: {} }] })).toEqual([]);
    for (const g of rejected) {
      expect(codes({ ...base, routes: { exclude: [g] } })).toContain("routes.exclude.0:pattern-limit");
      expect(codes({ ...base, headers: [{ source: g, headers: {} }] })).toContain("headers.0.source:pattern-limit");
    }
    expect(codes({ ...base, routes: { rewrites: [{ source: "/docs/:rest*", destination: "/d.html" }, { source: "/:a+/:b+/:c+", destination: "/x" }] } }))
      .toEqual(["routes.rewrites.1.source:pattern-limit"]);
    const many = Array.from({ length: 65 }, (_, i) => ({ source: "/f" + i, headers: {} }));
    expect(codes({ ...base, headers: many })).toEqual(["headers:pattern-limit"]);
  });

  test("the compiled check agrees with the source check", () => {
    for (const g of [...accepted, ...rejected.slice(0, 3)]) expect(compiledPatternProblem(globToRegExpSource(g))).toBe(patternProblem(g));
    for (const s of ["/docs/:rest*", "/u/:id", "/:a+/:b+/:c+", "/**/:x+"]) expect(compiledPatternProblem(compileRewriteSource(s))).toBe(patternProblem(s));
    expect(compiledPatternProblem("^(a+)+$")).toBe("not a compiled path pattern");
    const compiled = (compiledVectors as Array<{ compiled: CompiledRoutes }>).flatMap((v) => [...v.compiled.exclude, ...v.compiled.rewrites.map((r) => r.source)]);
    expect(compiled.length).toBeGreaterThan(0);
    for (const s of compiled) expect(compiledPatternProblem(s)).toBeNull();
  });

  test("what is accepted matches a long path that does not match quickly", () => {
    const paths = ["a", "a/", "aa/", "ab/"].flatMap((u) => { const s = "/" + u.repeat(Math.ceil(1020 / u.length)).slice(0, 1020); return [s, s + "/", s + "c"]; });
    const worst = ["/**a**/*b", "/**/**a*b", "/**a/**a/*a", "/*a*/a**b"];
    for (const g of worst) expect(patternProblem(g)).toBeNull();
    const t = performance.now();
    for (const g of worst) { const re = new RegExp(globToRegExpSource(g)); for (const p of paths) re.test(p); }
    expect(performance.now() - t).toBeLessThan(500);
  });
});

describe("resolveRoute", () => {
  const files = (list: string[]) => ({ has: (p: string) => list.includes(p) });
  const routes = (r: Partial<CompiledRoutes> = {}) => ok({ graft: 1, id: "com.acme", version: "1.0.0", routes: r }).routes;

  test("exact, index, clean URLs", () => {
    const f = files(["/index.html", "/about.html", "/docs/index.html", "/a.js"]);
    const r = routes();
    expect(resolveRoute(r, f, "/a.js", false)).toEqual({ kind: "file", path: "/a.js", status: 200 });
    expect(resolveRoute(r, f, "/", true)).toEqual({ kind: "file", path: "/index.html", status: 200 });
    expect(resolveRoute(r, f, "/about", true)).toEqual({ kind: "file", path: "/about.html", status: 200 });
    expect(resolveRoute(r, f, "/docs", true)).toEqual({ kind: "redirect", location: "/docs/", status: 301 });
    expect(resolveRoute(r, f, "/docs/", true)).toEqual({ kind: "file", path: "/docs/index.html", status: 200 });
  });

  test("SPA fallback only for navigations and outside exclude", () => {
    const f = files(["/index.html", "/assets/a.js"]);
    const r = ok({ graft: 1, id: "com.acme", version: "1.0.0", routes: { exclude: ["/assets/**"] } }).routes;
    expect(resolveRoute(r, f, "/orders/42", true)).toEqual({ kind: "file", path: "/index.html", status: 200 });
    expect(resolveRoute(r, f, "/orders/42", false)).toEqual({ kind: "not-found" });
    expect(resolveRoute(r, f, "/assets/missing.js", true)).toEqual({ kind: "not-found" });
    expect(resolveRoute(r, f, "/assets", true)).toEqual({ kind: "not-found" });
  });

  test("static mode and 404 page", () => {
    const m = ok({ graft: 1, id: "com.acme", version: "1.0.0", routes: { mode: "static" } }, ["/index.html", "/404.html"]);
    const f = files(["/index.html", "/404.html"]);
    expect(resolveRoute(m.routes, f, "/nope", true)).toEqual({ kind: "file", path: "/404.html", status: 404 });
  });

  test("rewrites", () => {
    const m = ok({ graft: 1, id: "com.acme", version: "1.0.0", routes: { mode: "static", rewrites: [{ source: "/docs/:rest*", destination: "/docs/index.html" }, { source: "/u/:id", destination: "/users/:id.html" }] } });
    const f = files(["/index.html", "/docs/index.html", "/users/7.html"]);
    expect(resolveRoute(m.routes, f, "/docs/a/b", true)).toEqual({ kind: "file", path: "/docs/index.html", status: 200 });
    expect(resolveRoute(m.routes, f, "/u/7", false)).toEqual({ kind: "file", path: "/users/7.html", status: 200 });
    expect(resolveRoute(m.routes, f, "/u/8", false)).toEqual({ kind: "not-found" });
  });

  test("trailingSlash never", () => {
    const r = routes({ trailingSlash: "never" });
    const f = files(["/index.html", "/docs/index.html"]);
    expect(resolveRoute(r, f, "/docs/", true)).toEqual({ kind: "redirect", location: "/docs", status: 301 });
    expect(resolveRoute(r, f, "/docs", true)).toEqual({ kind: "file", path: "/docs/index.html", status: 200 });
  });

  test("decodePathname", () => {
    expect(decodePathname("/a%20b/%E4%BD%A0")).toBe("/a b/你");
    expect(decodePathname("/%E0%A4%A")).toBeNull();
  });
});

describe("globToRegExpSource", () => {
  const m = (g: string, p: string) => new RegExp(globToRegExpSource(g)).test(p);
  test("patterns", () => {
    expect(m("/**/*.wasm", "/a/b/c.wasm")).toBe(true);
    expect(m("/**/*.wasm", "/c.wasm")).toBe(true);
    expect(m("/assets/**", "/assets")).toBe(true);
    expect(m("/assets/**", "/assets/x/y")).toBe(true);
    expect(m("/assets/**", "/assetsx")).toBe(false);
    expect(m("/*.js", "/a/b.js")).toBe(false);
    expect(m("/a?.js", "/ab.js")).toBe(true);
  });
});
