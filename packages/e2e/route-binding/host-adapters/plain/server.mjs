// The plain host page with the host's SPA fallback; main.js is bundled on request with the Graft sources.
import { build } from "esbuild";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { graftAlias } from "../shared/alias.mjs";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const port = Number(process.argv[2] ?? 5101);
let bundle;
const main = () =>
  (bundle ??= build({ entryPoints: [here("./main.js")], bundle: true, format: "esm", target: "es2022", write: false, sourcemap: "inline", alias: graftAlias }).then((r) => r.outputFiles[0].contents));
createServer(async (req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  try {
    if (path === "/main.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      return res.end(await main());
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(await readFile(here("./index.html")));
  } catch (e) {
    res.writeHead(500).end(String(e?.stack ?? e));
  }
}).listen(port, () => console.log("plain host on " + port));
