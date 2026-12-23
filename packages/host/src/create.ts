import { GraftError } from "./deps.js";
import { browserDom } from "./dom.js";
import { createHostWith, type CreateHostOptions, type GraftHost, type HostComponents } from "./host.js";
import { createRouter, type WindowLike } from "./rpc/index.js";

/**
 * Create a host (docs/design/04 §SDK.3.1): the router, registry, runtime provider and storage
 * service are assembled here. A component that is not wired in yet is reported when used.
 */
export async function createHost(options: CreateHostOptions): Promise<GraftHost> {
  return createHostWith(options, defaultComponents(options));
}

function defaultComponents(_options: CreateHostOptions): HostComponents {
  const missing = (part: string): never => {
    throw new GraftError("E_RUNTIME_UNSUPPORTED", "this build of @graft/host has no " + part + " yet", {
      detail: { reason: "component-missing", part },
    });
  };
  return {
    router: (o) =>
      createRouter({
        window: window as unknown as WindowLike,
        policy: o.policy,
        debug: o.debug,
        logger: o.logger,
        onDemand: o.onDemand,
      }),
    registry: missing("registry"),
    runtime: missing("runtime"),
    storage: missing("storage"),
    dom: browserDom(),
  };
}

