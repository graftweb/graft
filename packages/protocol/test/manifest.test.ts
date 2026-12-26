import { describe, expect, test } from "vitest";
import { decodePathname, globToRegExpSource, LEGACY_MANIFEST_SCHEMA_URLS, MANIFEST_SCHEMA_URL, parseSize, resolveRoute } from "../src/manifest/index.js";
import { manifestSchema, validateManifest } from "../src/manifest/validate.js";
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
