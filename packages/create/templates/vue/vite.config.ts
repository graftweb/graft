import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import graft from "@graftweb/vite-plugin";

export default defineConfig({
  base: "/", // an app is served at the root of its origin
  build: { target: "es2022" },
  plugins: [vue(), graft()],
});
