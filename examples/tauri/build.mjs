// Builds the frontend into dist/: the page, its script (the host SDK and @graft/host-tauri, bundled), and the app SDK
// of @graft/runtime at /__graft/sdk/, which the graft:// protocol serves to apps. Build the packages first (npm run build).
import { build } from "esbuild";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const pkg = (p) => here("../../packages/" + p);
await rm(here("./dist"), { recursive: true, force: true });
await mkdir(here("./dist"), { recursive: true });
await build({
  entryPoints: [here("./src/main.ts")], bundle: true, format: "esm", target: "es2022", outfile: here("./dist/main.js"),
  alias: {
    "@graft/protocol": pkg("protocol/src/index.ts"),
    "@graft/app/storage": pkg("app/src/storage/index.ts"),
    "@graft/pack": pkg("pack/src/index.ts"),
    "@graft/host": pkg("host/src/index.ts"),
    "@graft/host-tauri": pkg("host-tauri/src/index.ts"),
  },
});
await writeFile(here("./dist/index.html"), await readFile(here("./src/index.html")));
await cp(pkg("runtime/dist/site/__graft/sdk"), here("./dist/__graft/sdk"), { recursive: true });
console.log("examples/tauri/dist built");
