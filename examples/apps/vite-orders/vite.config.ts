import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { defineConfig, type Plugin } from "vite";

/** Write dist/files.json, the list of files the host demo installs (it has no directory listing). */
function listFiles(): Plugin {
  return {
    name: "graft-example-list-files",
    apply: "build",
    closeBundle() {
      const root = "dist";
      const walk = (dir: string): string[] =>
        readdirSync(dir).flatMap((name) => {
          const p = join(dir, name);
          return statSync(p).isDirectory() ? walk(p) : [relative(root, p).split("\\").join("/")];
        });
      const files = walk(root).filter((f) => f !== "files.json");
      writeFileSync(join(root, "files.json"), JSON.stringify(files, null, 2));
    },
  };
}

export default defineConfig({
  // graft.json is copied from public/ into the package root.
  base: "/",
  build: { target: "es2022" }, // top-level await
  plugins: [listFiles()],
});
