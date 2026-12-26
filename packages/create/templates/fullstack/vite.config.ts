import { defineConfig } from "vite";
import graft from "@graftweb/vite-plugin";
import rootstock from "@graftweb/rootstock-cli/vite";

// Where rootstock dev runs: its gateway and its local host (rootstock dev --port, --host-port).
const gateway = "http://localhost:8787";
const localHost = "http://localhost:8788";

export default defineConfig({
  base: "/", // an app is served at the root of its origin
  build: { target: "es2022" }, // top-level await
  // vite build writes the .graft (graft()) and the backend's .rootstock (rootstock()), side by side.
  plugins: [graft(), rootstock({ dir: "server" })],
  server: {
    // The simulated host reaches rootstock dev on its own origin (graft.dev.ts).
    proxy: {
      "/__rootstock/": { target: gateway, changeOrigin: true, rewrite: (path) => path.slice("/__rootstock".length) },
      "/__rootstock-host/": { target: localHost, changeOrigin: true, rewrite: (path) => path.slice("/__rootstock-host".length) },
    },
  },
});
