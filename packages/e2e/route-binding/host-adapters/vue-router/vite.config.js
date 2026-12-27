import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { viteAlias } from "../shared/alias.mjs";
// The Graft packages come from the repository's sources; Vue is the page's own.
export default defineConfig({ plugins: [vue()], resolve: { alias: viteAlias, dedupe: ["vue", "vue-router"] } });
