import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
// @ts-expect-error: plain ES module of the deployment, without types
import worker from "../deploy/cloudflare/worker.js";
import { main, serve } from "../src/cli.js";
import { createRuntimeHandler } from "../src/node.js";

const files: Record<string, string> = {
  "__graft/init.html": "<!doctype html>loader",
  "__graft/sw.js": "self.addEventListener('fetch',()=>{})",
  "__graft/init-0123456789.js": "init()",
  "__graft/sdk/app.js": "export {}",
  "__graft/sdk/chunks/storage-AB12.js": "export {}",
  "__graft/runtime.json": JSON.stringify({ hosts: ["*"], runtime: "0.0.0" }, null, 2) + "\n",
  "secret.txt": "outside /__graft/",
};

let site: string;
const servers: Server[] = [];
beforeAll(async () => {
  site = await mkdtemp(join(tmpdir(), "graft-runtime-"));
  for (const [p, c] of Object.entries(files)) {
    await mkdir(join(site, p, ".."), { recursive: true });
    await writeFile(join(site, p), c);
  }
});
afterAll(async () => {
  for (const s of servers) s.close();
  await rm(site, { recursive: true, force: true });
});

async function listen(handler: (req: never, res: never) => unknown): Promise<string> {
  const s = createServer(handler as never);
  servers.push(s);
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  return "http://127.0.0.1:" + (s.address() as AddressInfo).port;
}
// fetch() does not let a request set its Host header.
const at = (base: string, path: string, method = "GET", host = "k.localhost") =>
  new Promise<{ status: number; type: string | null; text: string; headers: Headers }>((ok, fail) => {
    const req = request(base + path, { method, headers: { host } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (c) => (text += c)).on("end", () => {
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") headers.set(k, v);
        ok({ status: res.statusCode!, type: headers.get("content-type"), text, headers });
      });
    });
    req.on("error", fail).end();
  });

describe("createRuntimeHandler", () => {
  test("serves like the Cloudflare Worker: same status, body and Graft headers for every path", async () => {
    const base = await listen(createRuntimeHandler({ site }));
    const env = {
      FRAME_ANCESTORS: "*",
      ASSETS: {
        fetch: async (r: Request) => {
          const p = new URL(r.url).pathname.slice(1);
          return p in files ? new Response(files[p]) : new Response("nope", { status: 404 });
        },
      },
    };
    const viaWorker = (path: string, method = "GET") =>
      (worker as { fetch(r: Request, e: unknown): Promise<Response> }).fetch(new Request("https://k.graftrun.top" + path, { method }), env);
    const paths = ["/", "/orders/42?x=1", "/secret.txt", "/__graft/init", "/__graft/init.html", "/__graft/sw.js", "/__graft/init-0123456789.js",
      "/__graft/sdk/app.js", "/__graft/sdk/chunks/storage-AB12.js", "/__graft/runtime.json", "/__graft/missing.js", "/__graft/sdk"];
    for (const p of paths) {
      const [a, b] = [await at(base, p), await viaWorker(p)];
      expect([p, a.status, a.text]).toEqual([p, b.status, await b.text()]);
      // Content types of files come from the asset server (here none); the handler's are checked below.
      for (const [k, v] of b.headers) if (k !== "content-type" || b.status !== 200) expect([p, k, a.headers.get(k)]).toEqual([p, k, v]);
      if (b.headers.get("content-type")?.startsWith("text/html")) expect(a.type).toBe(b.headers.get("content-type"));
    }
    expect((await at(base, "/x", "POST")).status).toBe(405);
    expect((await viaWorker("/x", "POST")).status).toBe(405);
  });

  test("content types, HEAD, and no file outside the site", async () => {
    const base = await listen(createRuntimeHandler({ site }));
    expect((await at(base, "/__graft/sw.js")).type).toBe("text/javascript; charset=utf-8");
    expect((await at(base, "/__graft/runtime.json")).type).toBe("application/json");
    expect((await at(base, "/anything")).type).toBe("text/html; charset=utf-8");
    const head = await at(base, "/__graft/sw.js", "HEAD");
    expect([head.status, head.headers.get("service-worker-allowed")]).toEqual([200, "/"]);
    for (const p of ["/__graft/../secret.txt", "/__graft/%2e%2e/secret.txt", "/__graft/..%2fsecret.txt"]) {
      expect((await at(base, p)).text).not.toBe(files["secret.txt"]);
    }
  });

  test("hosts: runtime.json and frame-ancestors", async () => {
    const base = await listen(createRuntimeHandler({ site, hosts: ["http://localhost:5173", "http://127.0.0.1:5173"] }));
    // The built site's other fields are kept.
    expect(JSON.parse((await at(base, "/__graft/runtime.json")).text)).toEqual({ hosts: ["http://localhost:5173", "http://127.0.0.1:5173"], runtime: "0.0.0" });
    expect((await at(base, "/")).headers.get("content-security-policy")).toMatch(/frame-ancestors http:\/\/localhost:5173 http:\/\/127\.0\.0\.1:5173$/);
    const any = await listen(createRuntimeHandler({ site }));
    expect(JSON.parse((await at(any, "/__graft/runtime.json")).text)).toEqual({ hosts: ["*"], runtime: "0.0.0" });
    const bare = await mkdtemp(join(tmpdir(), "graft-runtime-"));
    const none = await listen(createRuntimeHandler({ site: bare, hosts: ["http://localhost:5173"] }));
    expect(JSON.parse((await at(none, "/__graft/runtime.json")).text)).toEqual({ hosts: ["http://localhost:5173"] });
    await rm(bare, { recursive: true });
  });

  test("hosts: subdomain wildcards pass through to frame-ancestors; anything else is refused", async () => {
    const base = await listen(createRuntimeHandler({ site, hosts: ["https://*.example.com", "https://erp.example.com"] }));
    expect(JSON.parse((await at(base, "/__graft/runtime.json")).text).hosts).toEqual(["https://*.example.com", "https://erp.example.com"]);
    expect((await at(base, "/")).headers.get("content-security-policy")).toMatch(/frame-ancestors https:\/\/\*\.example\.com https:\/\/erp\.example\.com$/);
    expect(() => createRuntimeHandler({ site, hosts: ["https://a.example.com; script-src *"] })).toThrow(TypeError);
    expect(() => createRuntimeHandler({ site, hosts: ["*.example.com"] })).toThrow(/https:\/\/\*\.example\.com/);
  });
});

describe("graft-runtime serve", () => {
  test("--host-origin takes origins and subdomain wildcards", async () => {
    const lines: string[] = [];
    for (const bad of ["*", "*.example.com", "https://example.com/path"]) {
      await expect(main(["serve", "--port", "0", "--host-origin", bad], (l) => lines.push(l))).resolves.toBe(2);
    }
    expect(lines.join("\n")).toContain("https://*.example.com for its subdomains");
    const server = await main(["serve", "--port", "0", "--host-origin", "https://*.example.com"], () => {});
    expect(typeof server).toBe("object");
    (server as import("node:http").Server).close();
  });

  test("serves app host names; localhost itself gets 421 with the origin to use", async () => {
    const server = await serve({ port: 0, site });
    servers.push(server);
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    expect((await at(base, "/", "GET", "abc.localhost")).text).toBe(files["__graft/init.html"]);
    const bare = await at(base, "/", "GET", "localhost");
    expect(bare.status).toBe(421);
    expect(bare.text).toContain("http://{app}.localhost:");
    expect((await at(base, "/", "GET", "127.0.0.1")).status).toBe(421);
  });
});
