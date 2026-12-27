import { fileURLToPath } from "node:url";
import { graftAlias } from "../shared/alias.mjs";

// The Graft packages come from the repository's sources (outside this directory); Next.js's own React aliases apply
// to them as to the page. Built with webpack: next build --webpack.
export default {
  outputFileTracingRoot: fileURLToPath(new URL("../../../../../", import.meta.url)),
  experimental: { externalDir: true },
  webpack(config) {
    config.resolve.alias = { ...config.resolve.alias, ...Object.fromEntries(Object.entries(graftAlias).map(([k, v]) => [k + "$", v])) };
    // The sources import their TypeScript modules as .js.
    config.resolve.extensionAlias = { ...config.resolve.extensionAlias, ".js": [".ts", ".tsx", ".js"] };
    return config;
  },
};
