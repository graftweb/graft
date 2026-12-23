import { describe, expect, test } from "vitest";
// @ts-expect-error: plain ES modules of the deployment, without types
import { headersFor } from "../deploy/headers.mjs";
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
