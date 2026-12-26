import { defineConfig } from "vite";
const app = process.env.APP;
export default defineConfig({ root: "src/" + app, base: "/", build: { outDir: "../../dist/" + app, emptyOutDir: true, minify: false }, logLevel: "warn" });
