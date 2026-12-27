import { sveltekit } from "@sveltejs/kit/vite";
import adapter from "@sveltejs/adapter-node";
import { defineConfig } from "vite";
import { viteAlias } from "../shared/alias.mjs";
// The Graft packages come from the repository's sources; Svelte is the page's own.
export default defineConfig({ plugins: [sveltekit({ adapter: adapter() })], resolve: { alias: viteAlias, dedupe: ["svelte"] } });
