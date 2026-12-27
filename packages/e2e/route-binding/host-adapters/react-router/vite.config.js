import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteAlias } from "../shared/alias.mjs";
// The Graft packages come from the repository's sources; React is the page's own.
export default defineConfig({ plugins: [react()], resolve: { alias: viteAlias, dedupe: ["react", "react-dom"] } });
