// The built app with the host's SPA fallback.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "dist/angular/browser");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
createServer(async (req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  try {
    const body = await readFile(join(root, path));
    res.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" });
    return res.end(body);
  } catch {}
  res.writeHead(200, { "content-type": "text/html" });
  res.end(await readFile(join(root, "index.html")));
}).listen(5107, () => console.log("angular host on 5107"));
