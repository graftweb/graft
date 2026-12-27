import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
export default defineConfig({ plugins: [vue()], resolve: { alias: { "@lab": new URL("../shared/lab.js", import.meta.url).pathname } } });
