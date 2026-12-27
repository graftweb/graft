// The Graft packages the host pages import, resolved to the repository's sources (the pages' bundlers compile them).
import { fileURLToPath } from "node:url";

const pkg = (p) => fileURLToPath(new URL("../../../../" + p, import.meta.url));

/** Subpaths first: a bundler that matches prefixes would take "@graftweb/host" for "@graftweb/host/bind". */
export const graftAlias = {
  "@graftweb/protocol/manifest": pkg("protocol/src/manifest/validate.ts"),
  "@graftweb/protocol/standard-schema": pkg("protocol/src/standard-schema.ts"),
  "@graftweb/protocol/history-shim": pkg("protocol/src/history-shim.ts"),
  "@graftweb/protocol": pkg("protocol/src/index.ts"),
  "@graftweb/pack/hash": pkg("pack/src/hash.ts"),
  "@graftweb/pack": pkg("pack/src/index.ts"),
  "@graftweb/app/storage": pkg("app/src/storage/index.ts"),
  "@graftweb/app": pkg("app/src/index.ts"),
  "@graftweb/host/bind": pkg("host/src/bind/index.ts"),
  "@graftweb/host/element": pkg("host/src/element.ts"),
  "@graftweb/host": pkg("host/src/index.ts"),
  "@graftweb/react/host": pkg("react/src/host.tsx"),
  "@graftweb/vue/host": pkg("vue/src/host.ts"),
  "@graftweb/svelte/host": pkg("svelte/src/host.ts"),
  "@rb": fileURLToPath(new URL("./rb.js", import.meta.url)),
};

/** The same as Vite aliases, exact matches. */
export const viteAlias = Object.entries(graftAlias).map(([k, v]) => ({ find: new RegExp("^" + k.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&") + "$"), replacement: v }));
