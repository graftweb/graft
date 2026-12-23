// Copies the runtime origin's site out of @graftweb/runtime into ./public, the Worker's static assets, and writes
// __graft/runtime.json: the host origins allowed to embed apps, from RUNTIME_HOSTS (comma or space separated; "*" by
// default, a public runtime origin). Keep it equal to FRAME_ANCESTORS in wrangler.jsonc.
import { siteDir } from "@graftweb/runtime/node";
import { cp, rm, writeFile } from "node:fs/promises";

const out = new URL("../public/", import.meta.url);
await rm(out, { recursive: true, force: true });
await cp(siteDir(), out, { recursive: true });
const hosts = (process.env.RUNTIME_HOSTS ?? "*").split(/[\s,]+/).filter(Boolean);
for (const h of hosts) {
  if (h !== "*" && !/^https?:\/\/[^/\s]+$/.test(h)) throw new Error("RUNTIME_HOSTS: " + h + " is not an origin such as https://erp.example.com");
}
await writeFile(new URL("__graft/runtime.json", out), JSON.stringify({ hosts }, null, 2) + "\n");
console.log("public/: the runtime origin's site; hosts " + JSON.stringify(hosts));
