/**
 * For a host's Vite project: its dev server is also a runtime origin, on http://{app}.localhost:<port>, served by
 * @graftweb/runtime's handler, and virtual:graft/runtime says that origin to the host's code.
 */
import { createRuntimeHandler } from "@graftweb/runtime/node";
import type { Plugin } from "vite";

export interface GraftRuntimeOptions {
  /** The host origins allowed to embed apps (runtime.json, frame-ancestors), "https://*.example.com" for subdomains; default any. */
  hosts?: string[];
  /** The runtime origin's built site; default @graftweb/runtime's. */
  site?: string;
}

const RUNTIME_ID = "virtual:graft/runtime";
const RUNTIME_RESOLVED = "\0graft:runtime";

/** The dev server answers requests for *.localhost as the runtime origin; other requests are the host's. */
export function graftRuntime(options: GraftRuntimeOptions = {}): Plugin {
  let serve = false;
  return {
    name: "graft:runtime",
    configResolved(c) {
      serve = c.command === "serve";
    },
    resolveId(id) {
      return id === RUNTIME_ID ? RUNTIME_RESOLVED : null;
    },
    load(id) {
      if (id !== RUNTIME_RESOLVED) return null;
      // In the browser: the dev server's own port, whatever name the host page was opened with. After build: none,
      // so that createHost uses its default (or the host's own fallback).
      return serve
        ? 'export const runtimeOrigin = location.protocol + "//{app}.localhost" + (location.port ? ":" + location.port : "");\n'
        : "export const runtimeOrigin = undefined;\n";
    },
    configureServer(server) {
      const handler = createRuntimeHandler(options);
      // Before Vite's own middlewares, so that the runtime origin's pages are not transformed as the host's.
      server.middlewares.use((req, res, next) => {
        const name = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
        if (!name.endsWith(".localhost")) return next();
        handler(req, res).catch(next);
      });
    },
  };
}
