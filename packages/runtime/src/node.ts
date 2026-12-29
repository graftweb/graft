// For Node: where the runtime origin's built site is, and a handler that serves it (docs/guide/runtime-origin.md).
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMON, LOADER, headersFor } from "../deploy/headers.mjs";

import { isHostEntry } from "./hosts.js";

export { isDocumentType } from "./serve.js";
export { hostAllowed, isHostEntry } from "./hosts.js";
export { injectScripts, makeNonce, scriptsAllowed, withNonce, type InjectOptions, type Injected } from "./inject.js";

/** The absolute path of the runtime origin's site (this package's dist/site/): copy or serve it as is. */
export function siteDir(): string {
  return fileURLToPath(new URL("./site/", import.meta.url));
}

export interface RuntimeHandlerOptions {
  /** The built site; default siteDir(). */
  site?: string;
  /**
   * The host origins allowed to embed apps: the loader page's frame-ancestors, and "hosts" of runtime.json (its other
   * fields are the built site's). An origin, "https://*.example.com" for its subdomains, or "*". Default ["*"].
   */
  hosts?: string[];
}

export type RuntimeHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
};

/**
 * Serves the runtime origin as deploy/cloudflare/worker.js does, on every host name it is given: the site's files
 * under /__graft/, the loader page for every other path, the headers of deploy/headers.mjs. runtime.json lists hosts.
 * For local development (graft-runtime serve, @graftweb/vite-plugin's graftRuntime()) and tests.
 */
export function createRuntimeHandler(opts: RuntimeHandlerOptions = {}): RuntimeHandler {
  const site = resolve(opts.site ?? siteDir());
  const hosts = opts.hosts?.length ? [...opts.hosts] : ["*"];
  const bad = hosts.find((h) => !isHostEntry(h));
  if (bad !== undefined) throw new TypeError("hosts: " + JSON.stringify(bad) + " is not \"*\", an origin, or an origin such as https://*.example.com");
  const frameAncestors = hosts.includes("*") ? "*" : hosts.join(" ");
  return async (req, res) => {
    const send = (status: number, headers: Record<string, string>, body: string | Buffer) => {
      res.writeHead(status, headers);
      res.end(req.method === "HEAD" ? undefined : body);
    };
    if (req.method !== "GET" && req.method !== "HEAD") {
      return send(405, { ...COMMON, Allow: "GET, HEAD" }, "method not allowed");
    }
    const notFound = () => send(404, { ...COMMON, "Content-Type": "text/plain; charset=utf-8" }, "not found");
    // The URL parser resolves dot segments, %2e%2e included.
    const path = new URL(req.url ?? "/", "http://runtime").pathname;
    const loader = !path.startsWith("/__graft/") || path === "/__graft/init" || path === LOADER;
    let body: string | Buffer | null;
    if (path === "/__graft/runtime.json") {
      const built: unknown = await readFile(join(site, path), "utf8").then(JSON.parse).catch(() => null);
      const fields = typeof built === "object" && built !== null && !Array.isArray(built) ? built : {};
      body = JSON.stringify({ ...fields, hosts }, null, 2) + "\n";
    } else {
      const file = join(site, loader ? LOADER : path);
      if (!file.startsWith(site + sep)) return notFound();
      body = await readFile(file).catch(() => null);
      if (!body) return notFound();
    }
    const headers = { "Content-Type": TYPES[extname(path)] ?? "application/octet-stream", ...headersFor(path, { loader, frameAncestors }) };
    if (loader) headers["Content-Type"] = "text/html; charset=utf-8";
    send(200, headers, body);
  };
}
