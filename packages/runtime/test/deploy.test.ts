import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { COMMON, headersFor, RULES } from "../deploy/headers.mjs";
// @ts-expect-error: plain ES modules of the deployment, without types
import worker from "../deploy/cloudflare/worker.js";

describe("runtime origin headers", () => {
  test("by path", () => {
    expect(headersFor("/__graft/sw.js")).toMatchObject({ "Service-Worker-Allowed": "/", "Cache-Control": "no-cache", "Cross-Origin-Resource-Policy": "cross-origin" });
    expect(headersFor("/__graft/init-0123456789.js")["Cache-Control"]).toContain("immutable");
    expect(headersFor("/__graft/sdk/chunks/storage-AB12.js")["Cache-Control"]).toContain("immutable");
    expect(headersFor("/__graft/sdk/app.js")["Cache-Control"]).toBe("no-cache");
    expect(headersFor("/__graft/sdk/chunks/x/y.js")["Cache-Control"]).toBeUndefined();
    const page = headersFor("/x", { loader: true, frameAncestors: "https://erp.example" });
    expect(page["Content-Security-Policy"]).toBe("default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors https://erp.example");
    expect(page["Cross-Origin-Embedder-Policy"]).toBe("require-corp");
    expect(page["Cache-Control"]).toBe("no-cache, no-transform");
  });
});

describe("nginx.conf.example", () => {
  // location → the headers it adds; nginx uses an outer level's add_header only where a location has none.
  const conf = readFileSync(new URL("../deploy/nginx.conf.example", import.meta.url), "utf8").replace(/#.*$/gm, "");
  const locations = new Map<string, Set<string>>();
  for (const m of conf.matchAll(/location\s+([^{]+?)\s*\{([^}]*)\}/g)) {
    locations.set(m[1]!.trim(), new Set([...m[2]!.matchAll(/add_header\s+(\S+)/g)].map((h) => h[1]!.toLowerCase())));
  }
  const names = (h: Record<string, string>) => Object.keys(h).filter((k) => k !== "Content-Type").map((k) => k.toLowerCase());

  test("every location adds the headers of every response", () => {
    expect(locations.size).toBeGreaterThan(5);
    for (const [loc, set] of locations) for (const h of names(COMMON)) expect([loc, set.has(h)]).toEqual([loc, true]);
  });

  test("the path rules and the loader page have their headers", () => {
    const at = (loc: string) => locations.get(loc) ?? new Set<string>();
    const rule = (glob: string) => names(RULES.find(([p]) => p === glob)![1]);
    for (const h of rule("/__graft/sw.js")) expect(at("= /__graft/sw.js").has(h)).toBe(true);
    for (const h of rule("/__graft/init-*.js")) expect(at("^~ /__graft/init-").has(h)).toBe(true);
    for (const h of rule("/__graft/sdk/chunks/*")) expect(at("^~ /__graft/sdk/chunks/").has(h)).toBe(true);
    for (const loc of ["/", "= /__graft/init", "= /__graft/init.html"]) {
      for (const h of names(headersFor("/x", { loader: true }))) expect([loc, at(loc).has(h)]).toEqual([loc, true]);
    }
  });
});

describe("Cloudflare Worker", () => {
  const files: Record<string, string> = {
    "/__graft/init.html": "<!doctype html>loader",
    "/__graft/sw.js": "self.addEventListener('fetch',()=>{})",
    "/__graft/runtime.json": '{"hosts":["*"]}',
  };
  const env = {
    FRAME_ANCESTORS: "*",
    ASSETS: { fetch: async (r: Request) => { const p = new URL(r.url).pathname; return p in files ? new Response(files[p]) : new Response("nope", { status: 404 }); } },
  };
  const get = (path: string, method = "GET") => (worker as { fetch(r: Request, e: unknown): Promise<Response> }).fetch(new Request("https://k.graftrun.top" + path, { method }), env);

  test("every path outside /__graft/ is the loader page", async () => {
    for (const p of ["/", "/orders/42?x=1", "/__graft/init", "/__graft/init.html"]) {
      const r = await get(p);
      expect([p, r.status, await r.text(), r.headers.get("content-type")]).toEqual([p, 200, "<!doctype html>loader", "text/html; charset=utf-8"]);
      expect(r.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
    }
  });

  test("files under /__graft/ are themselves, with their headers; missing ones are 404", async () => {
    const sw = await get("/__graft/sw.js");
    expect([sw.status, await sw.text(), sw.headers.get("service-worker-allowed")]).toEqual([200, files["/__graft/sw.js"], "/"]);
    expect((await get("/__graft/runtime.json")).headers.get("content-type")).toBe("application/json");
    expect((await get("/__graft/missing.js")).status).toBe(404);
    expect((await get("/x", "POST")).status).toBe(405);
  });
});
