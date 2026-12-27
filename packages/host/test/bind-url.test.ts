import { describe, expect, test } from "vitest";
import {
  bindingKey, canonicalRoute, fromHostUrl, mappingsConflict, resolveMapping, sameRoute, toHostUrl,
  type HostUrlParts, type UrlMappingOptions,
} from "../src/bind/url.js";
import vectors from "./bind-url-vectors.json";

// Route binding's URL mapping, as data: other implementations of the mapping (a native host) can read the same file.
interface MappingCase {
  /** toHostUrl(app, current) is host; then fromHostUrl(host) is back (default: app, normalized). */
  app?: string;
  current?: string;
  host?: string | null;
  back?: string;
  /** fromHostUrl(from) is app. */
  from?: string;
}
interface MappingVector {
  name: string;
  options: UrlMappingOptions;
  extraHostParams?: string[];
  cases: MappingCase[];
}

const parts = (url: string): HostUrlParts => {
  const u = new URL(url, "https://host.example");
  return { pathname: u.pathname, search: u.search, hash: u.hash };
};

describe("canonicalRoute", () => {
  for (const [route, want] of vectors.canonical as [string, string | null][]) {
    test(JSON.stringify(route).slice(0, 40), () => expect(canonicalRoute(route)).toBe(want));
  }
});

describe("sameRoute", () => {
  for (const [a, b, want] of vectors.same as [string, string, boolean][]) {
    test(a + " vs " + b, () => {
      expect(sameRoute(a, b)).toBe(want);
      expect(sameRoute(b, a)).toBe(want);
    });
  }
});

describe("mapping vectors", () => {
  for (const v of vectors.mappings as MappingVector[]) {
    test(v.name, () => {
      const m = resolveMapping(v.options);
      for (const c of v.cases) {
        if (c.from !== undefined) {
          expect([c.from, fromHostUrl(m, parts(c.from), v.extraHostParams)]).toEqual([c.from, c.app]);
          continue;
        }
        const host = toHostUrl(m, c.app!, parts(c.current ?? "/"), v.extraHostParams);
        expect([c.app, host]).toEqual([c.app, c.host]);
        if (host === null) continue;
        expect([host, fromHostUrl(m, parts(host), v.extraHostParams)]).toEqual([host, c.back ?? canonicalRoute(c.app!)]);
        // The host URL parses to itself, so a browser's location reports what the binding wrote.
        const p = parts(host);
        expect(p.pathname + p.search + p.hash).toBe(host);
      }
    });
  }
});

describe("resolveMapping", () => {
  test("defaults", () => {
    expect(resolveMapping({ path: "/products/" })).toEqual({
      mode: "path", path: "/products", scope: "/", search: "app", hash: "app", hostParams: [], paramPrefix: "app.", trailingSlash: "never",
    });
    expect(resolveMapping({ param: "panel" })).toEqual({ mode: "param", param: "panel", scope: "/" });
  });
  for (const o of vectors.invalid) {
    test("rejects " + JSON.stringify(o), () => expect(() => resolveMapping(o as UrlMappingOptions)).toThrow(TypeError));
  }
  for (const [o, key] of vectors.keys as [UrlMappingOptions, string][]) {
    test("key of " + JSON.stringify(o), () => expect(bindingKey(resolveMapping(o))).toBe(key));
  }
});

describe("mappingsConflict", () => {
  for (const [a, b, want] of vectors.conflicts as [UrlMappingOptions, UrlMappingOptions, boolean][]) {
    test(JSON.stringify(a) + " / " + JSON.stringify(b), () => {
      expect(mappingsConflict(resolveMapping(a), resolveMapping(b))).toBe(want);
      expect(mappingsConflict(resolveMapping(b), resolveMapping(a))).toBe(want);
    });
  }
});

describe("prefixing is reversible", () => {
  const m = resolveMapping({ path: "/p", hostParams: ["lang", "utm_*"] });
  const names = ["lang", "app.lang", "app.app.lang", "utm_x", "app.utm_x", "q", "app.", "app"];
  for (const n of names) {
    test(n, () => {
      const route = "/x?" + n + "=1&z=2";
      const host = toHostUrl(m, route, parts("/p?lang=zh&utm_a=b"))!;
      expect(fromHostUrl(m, parts(host))).toBe(route);
      expect(host.startsWith("/p/x?lang=zh&utm_a=b&")).toBe(true);
    });
  }
});
