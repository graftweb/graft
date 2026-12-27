import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import vue from "@vitejs/plugin-vue";
import solid from "vite-plugin-solid";
import preact from "@preact/preset-vite";
const app = process.env.APP;
const kind = { vue: "vue", "vue-hash": "vue", solid: "solid", "preact-iso": "preact", "preact-iso-navapi": "preact", "wouter-preact": "preact", angular: "none", hash: "none", mpa: "none" }[app] || "react";
const plugins = { react: [react()], vue: [vue()], solid: [solid()], preact: [preact()], none: [] }[kind];
export default defineConfig({
  root: "src/" + app,
  base: "/",
  plugins,
  build: { outDir: "../../dist/" + app, emptyOutDir: true, minify: false, rollupOptions: app === "mpa" ? { input: { index: path.resolve("src/mpa/index.html"), a: path.resolve("src/mpa/a.html"), b: path.resolve("src/mpa/b.html") } } : undefined },
  logLevel: "warn",
});
