import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const path = (p: string) => fileURLToPath(new URL(`./packages/${p}`, import.meta.url));
const src = (pkg: string) => path(`${pkg}/src/index.ts`);

export default defineConfig({
  resolve: {
    // Subpath exports first: a package alias would also match its subpaths.
    alias: [
      { find: /^@graft\/host\/internal$/, replacement: path("host/src/internal.ts") },
      { find: /^@graft\/host\/element$/, replacement: path("host/src/element.ts") },
      { find: /^@graft\/pack\/node$/, replacement: path("pack/src/node.ts") },
      { find: /^@graft\/app\/storage$/, replacement: path("app/src/storage/index.ts") },
      { find: /^@graft\/protocol$/, replacement: src("protocol") },
      { find: /^@graft\/app$/, replacement: src("app") },
      { find: /^@graft\/host$/, replacement: src("host") },
      { find: /^@graft\/pack$/, replacement: src("pack") },
    ],
  },
  test: {
    include: ["packages/*/test/**/*.test.{ts,tsx}"],
  },
});
