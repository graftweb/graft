import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (pkg: string) => fileURLToPath(new URL(`./packages/${pkg}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@graft/protocol": src("protocol"),
      "@graft/app/storage": fileURLToPath(new URL("./packages/app/src/storage/index.ts", import.meta.url)),
      "@graft/app": src("app"),
      "@graft/app-fs": src("app-fs"),
      "@graft/host": src("host"),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
  },
});
