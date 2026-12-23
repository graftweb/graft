import { describe, expect, test } from "vitest";
import { fileHeaders, parseRange } from "../src/serve.js";
import { keysOf } from "../src/shared.js";
import type { RuntimeIndex } from "../src/shared.js";

const idx = (over: Partial<RuntimeIndex> = {}): RuntimeIndex => ({
  format: 1, appId: "com.acme.a", version: "1.0.0", contentHash: "c".repeat(64), entry: "/index.html",
  routes: { mode: "spa", fallback: "/index.html", exclude: [], cleanUrls: true, trailingSlash: "auto", rewrites: [] },
  headers: [{ source: "^/assets/.*$", headers: { "cache-control": "max-age=60" } }],
  files: { "/index.html": { h: "a".repeat(64), s: 10, t: "text/html; charset=utf-8", p: 0, o: 0 }, "/big.bin": { h: "b".repeat(64), s: 1e6, t: "application/octet-stream" } },
  packs: 1,
  policy: { csp: "default-src 'self'", corp: false },
  env: { hostOrigins: [], appId: "com.acme.a", version: "1.0.0", contentHash: "c".repeat(64), runtimeVersion: "0.0.0" },
  ...over,
});

describe("parseRange", () => {
  test("forms", () => {
    expect(parseRange(null, 100)).toBe("none");
    expect(parseRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=50-1000", 100)).toEqual({ start: 50, end: 99 });
    expect(parseRange("bytes=100-", 100)).toBe("invalid");
    expect(parseRange("bytes=5-1", 100)).toBe("invalid");
    expect(parseRange("bytes=-0", 100)).toBe("invalid");
    expect(parseRange("bytes=0-1,5-6", 100)).toBe("none");
    expect(parseRange("items=0-1", 100)).toBe("none");
  });
});

describe("fileHeaders", () => {
  test("HTML gets the CSP; app rules apply; COEP and CORP only for cross-origin isolated hosts", () => {
    const i = idx();
    const html = fileHeaders(i, "/index.html", i.files["/index.html"]!);
    expect(html.get("content-security-policy")).toBe("default-src 'self'");
    expect(html.get("x-content-type-options")).toBe("nosniff");
    expect(html.get("cross-origin-resource-policy")).toBeNull();
    expect(html.get("etag")).toBe('"' + "a".repeat(64) + '"');
    const asset = fileHeaders(i, "/assets/x.js", { h: "d", s: 1, t: "text/javascript" });
    expect(asset.get("cache-control")).toBe("max-age=60");
    expect(asset.get("content-security-policy")).toBe("frame-ancestors 'none'");
    const coi = idx({ policy: { csp: "x", corp: true, coep: "credentialless" } });
    const h2 = fileHeaders(coi, "/index.html", coi.files["/index.html"]!);
    expect([h2.get("cross-origin-resource-policy"), h2.get("cross-origin-embedder-policy")]).toEqual(["cross-origin", "credentialless"]);
  });

  test("every document type gets the app's CSP; everything else frame-ancestors", () => {
    const i = idx({ env: { hostOrigins: ["https://erp.example"], appId: "a", version: "1", contentHash: "c", runtimeVersion: "0" } });
    const csp = (t: string) => fileHeaders(i, "/x", { h: "d", s: 1, t }).get("content-security-policy");
    for (const t of ["image/svg+xml; charset=utf-8", "application/xhtml+xml", "text/xml", "application/xml", "application/atom+xml"]) expect([t, csp(t)]).toEqual([t, "default-src 'self'"]);
    for (const t of ["text/javascript; charset=utf-8", "image/png", "application/json", "text/plain"]) expect([t, csp(t)]).toEqual([t, "frame-ancestors https://erp.example"]);
    const none = idx({ env: { hostOrigins: [], appId: "a", version: "1", contentHash: "c", runtimeVersion: "0" } });
    expect(fileHeaders(none, "/x.js", { h: "d", s: 1, t: "text/javascript" }).get("content-security-policy")).toBe("frame-ancestors 'none'");
  });

  test("cache keys of an index", () => {
    expect(keysOf(idx()).sort()).toEqual(["/__graft/blob/" + "b".repeat(64), "/__graft/pack/" + "c".repeat(64) + "/0"]);
  });
});
