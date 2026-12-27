// Static server with the host's SPA fallback: every path serves index.html, except the files that exist.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const roots = [here, join(here, "../shared")];
const types = { ".html": "text/html", ".js": "text/javascript" };
const port = Number(process.argv[2] ?? 5101);
createServer(async (req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  for (const root of roots) {
    try {
      const body = await readFile(join(root, path));
      res.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" });
      return res.end(body);
    } catch {}
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(await readFile(join(here, "index.html")));
}).listen(port, () => console.log("plain host on " + port));
