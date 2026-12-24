import { defineConfig } from "vite";
import { graftRuntime } from "@graftweb/vite-plugin";

export default defineConfig({
  build: { target: "es2022" }, // top-level await
  // In development the dev server is also the runtime origin where apps run: http://{app}.localhost:<port>.
  plugins: [graftRuntime()],
});
