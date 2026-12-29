#!/usr/bin/env node
/**
 * graft-runtime serve [--port 4400] [--listen 127.0.0.1] [--host-origin <origin>]...
 * A runtime origin for local development, on http://{app}.localhost:<port> (docs/guide/runtime-origin.md).
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { isHostEntry } from "./hosts.js";
import { createRuntimeHandler } from "./node.js";
import { VERSION } from "./version.js";

const USAGE = `usage: graft-runtime serve [--port 4400] [--listen 127.0.0.1] [--host-origin <origin>]...

Serves the runtime origin on http://{app}.localhost:<port>, for local development.
  --port         the port (default 4400; 0: any free port)
  --listen       the address to listen on (default 127.0.0.1)
  --host-origin  a host origin allowed to embed apps, such as http://localhost:5173, or
                 https://*.example.com for its subdomains; repeat for more (default: any)`;

export interface ServeOptions {
  port?: number;
  listen?: string;
  hosts?: string[];
  site?: string;
}

/** Listens; requests for a host name without a dot (localhost) or for an address get 421 and the origin to use. */
export async function serve(opts: ServeOptions = {}): Promise<Server> {
  const handler = createRuntimeHandler({ ...(opts.hosts ? { hosts: opts.hosts } : {}), ...(opts.site ? { site: opts.site } : {}) });
  const server = createServer((req, res) => {
    const name = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (!name.includes(".") || /^[\d.]+$/.test(name) || name.startsWith("[")) {
      res.writeHead(421, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("This is a Graft runtime origin: apps run on http://{app}.localhost:" + (server.address() as AddressInfo).port + "\n");
      return;
    }
    handler(req, res).catch((e) => { res.writeHead(500).end(String(e)); });
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(opts.port ?? 4400, opts.listen ?? "127.0.0.1", ok);
  });
  return server;
}

export async function main(argv: string[], out: (s: string) => void = console.log): Promise<number | Server> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true,
      options: { port: { type: "string" }, listen: { type: "string" }, "host-origin": { type: "string", multiple: true }, help: { type: "boolean", short: "h" } },
    });
  } catch (e) {
    out((e as Error).message + "\n\n" + USAGE);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) { out(USAGE); return 0; }
  if (positionals.length !== 1 || positionals[0] !== "serve") { out(USAGE); return 2; }
  const port = Number(values.port ?? 4400);
  if (!Number.isInteger(port) || port < 0 || port > 65535) { out("bad --port " + values.port); return 2; }
  const hosts = values["host-origin"] ?? [];
  for (const h of hosts) {
    if (h === "*" || !isHostEntry(h)) { out("bad --host-origin " + h + ": an origin such as http://localhost:5173, or https://*.example.com for its subdomains"); return 2; }
  }
  const server = await serve({ port, hosts, ...(values.listen ? { listen: values.listen } : {}) });
  const origin = "http://{app}.localhost:" + (server.address() as AddressInfo).port;
  out(`Graft runtime origin ${VERSION} on ${origin}`);
  out(`  host origins: ${hosts.length ? hosts.join(" ") : "any (--host-origin to restrict)"}`);
  out(`  createHost({ runtime: { origin: "${origin}" } })`);
  return server;
}

const invoked = process.argv[1] && /(?:^|[\\/])(cli\.js|graft-runtime)$/.test(process.argv[1]);
if (invoked) {
  main(process.argv.slice(2)).then(
    (r) => { if (typeof r === "number") process.exit(r); },
    (e) => {
      process.stderr.write(String(e instanceof Error ? e.message : e) + "\n");
      process.exit(1);
    },
  );
}
