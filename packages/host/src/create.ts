import { GraftError } from "./deps.js";
import { browserDom } from "./dom.js";
import { createHostWith, type CreateHostOptions, type GraftHost, type HostComponents } from "./host.js";

/**
 * Create a host (docs/design/04 §SDK.3.1). The router, registry, runtime provider and storage service
 * are assembled here; until a component is wired in, createHost reports which one is missing.
 */
export async function createHost(options: CreateHostOptions): Promise<GraftHost> {
  return createHostWith(options, await defaultComponents(options));
}

async function defaultComponents(_options: CreateHostOptions): Promise<HostComponents> {
  const missing = (part: string): never => {
    throw new GraftError("E_RUNTIME_UNSUPPORTED", "this build of @graft/host has no " + part + " yet", {
      detail: { reason: "component-missing", part },
    });
  };
  const dom = browserDom();
  return {
    router: () => missing("router"),
    registry: missing("registry"),
    runtime: missing("runtime"),
    storage: missing("storage"),
    dom,
  };
}
