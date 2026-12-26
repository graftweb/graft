import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({ plugins: [react()], resolve: { alias: { "@lab": new URL("../shared/lab.js", import.meta.url).pathname } } });
