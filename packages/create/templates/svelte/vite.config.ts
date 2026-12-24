import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import graft from "@graftweb/vite-plugin";

export default defineConfig({
  base: "/", // an app is served at the root of its origin
  build: { target: "es2022" }, // top-level await
  plugins: [svelte(), graft()],
});
