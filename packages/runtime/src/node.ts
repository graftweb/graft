// For deployment scripts in Node: where the runtime origin's built site is (docs/guide/runtime-origin.md).
import { fileURLToPath } from "node:url";

/** The absolute path of the runtime origin's site (this package's dist/site/): copy or serve it as is. */
export function siteDir(): string {
  return fileURLToPath(new URL("./site/", import.meta.url));
}
