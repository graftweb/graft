import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const path = (p: string) => fileURLToPath(new URL(`./packages/${p}`, import.meta.url));
const src = (pkg: string) => path(`${pkg}/src/index.ts`);

export default defineConfig({
  resolve: {
    // Subpath exports first: a package alias would also match its subpaths.
    alias: [
      { find: /^@graftweb\/host\/internal$/, replacement: path("host/src/internal.ts") },
      { find: /^@graftweb\/host\/storage$/, replacement: path("host/src/storage/public.ts") },
      { find: /^@graftweb\/host\/element$/, replacement: path("host/src/element.ts") },
      { find: /^@graftweb\/host\/bind$/, replacement: path("host/src/bind/index.ts") },
      { find: /^@graftweb\/pack\/node$/, replacement: path("pack/src/node.ts") },
      { find: /^@graftweb\/pack\/hash$/, replacement: path("pack/src/hash.ts") },
      { find: /^@graftweb\/runtime\/node$/, replacement: path("runtime/src/node.ts") },
      { find: /^@graftweb\/app\/storage$/, replacement: path("app/src/storage/index.ts") },
      { find: /^@graftweb\/app\/history$/, replacement: path("app/src/history.ts") },
      { find: /^@graftweb\/app\/ui$/, replacement: path("app/src/ui.ts") },
      { find: /^@graftweb\/protocol\/manifest$/, replacement: path("protocol/src/manifest/validate.ts") },
      { find: /^@graftweb\/protocol\/standard-schema$/, replacement: path("protocol/src/standard-schema.ts") },
      { find: /^@graftweb\/protocol\/history-shim$/, replacement: path("protocol/src/history-shim.ts") },
      { find: /^@graftweb\/protocol$/, replacement: src("protocol") },
      { find: /^@graftweb\/app$/, replacement: src("app") },
      { find: /^@graftweb\/host$/, replacement: src("host") },
      { find: /^@graftweb\/pack$/, replacement: src("pack") },
    ],
  },
  test: {
    include: ["packages/*/test/**/*.test.{ts,tsx}"],
  },
});
