// The host page of the end-to-end tests: installs packages and mounts them, driven by Playwright through window.graftTest.
import { BOOT_METHODS } from "@graft/protocol";
import type { BootErrorReport } from "@graft/protocol";
import { createRegistry, memoryContentStore } from "../../host/src/registry/index.js";
import { createLoaderService, localStorageHints, swRuntime } from "../../host/src/runtime/index.js";
import type { LoaderTarget } from "../../host/src/runtime/index.js";
import { startShim } from "./shim.js";
import type { ShimInstance } from "./shim.js";

const registry = createRegistry({ store: memoryContentStore() });
const runtime = swRuntime({ origin: location.protocol + "//{app}." + location.host });
const loads = new Map<string, LoaderTarget>();
const errors: BootErrorReport[] = [];
const readies: string[] = [];
const loader = createLoaderService({
  registry, runtime, hints: localStorageHints(), hostOrigins: [location.origin],
  resolve: (c) => (c.kind === "app" ? loads.get(c.instanceId) : undefined),
  onError: (_c, r) => errors.push(r),
  onReady: (_c, h) => readies.push(h),
});
const shim = startShim(loader.methods);

let seq = 0;

const api = {
  async install(files: Record<string, string>, opts: { activate?: boolean } = {}) {
    const a = await registry.install({ files }, opts);
    return { appId: a.appId, version: a.activeVersion, contentHash: a.contentHash };
  },
  async origin(appId: string) {
    return runtime.originFor(appId);
  },
  /** Creates an iframe for an app; resolves with its id once the frame has loaded a page that is not the loader. */
  async mount(appId: string, opts: { route?: string; version?: string; direct?: boolean; op?: "prefetch" | "purge" } = {}) {
    const instanceId = "i" + ++seq;
    const app = await registry.get(appId);
    if (!app) throw new Error("not installed");
    const version = opts.version ?? app.activeVersion;
    const index = await registry.index(appId, version);
    const origin = await runtime.originFor(appId);
    const direct = opts.direct ?? loader.hints.get(origin) === index.contentHash;
    const spec = await runtime.frameFor(appId, { grant: await registry.grant(appId), route: opts.route ?? "/", direct, ...(opts.op ? { op: opts.op } : {}) });
    loads.set(instanceId, { appId, version });
    const frame = document.createElement("iframe");
    frame.src = spec.src;
    frame.setAttribute("sandbox", spec.sandbox);
    if (spec.allow) frame.allow = spec.allow;
    frame.name = spec.name;
    frame.referrerPolicy = spec.referrerPolicy;
    frame.id = instanceId;
    frame.style.width = "400px";
    frame.style.height = "200px";
    const inst: ShimInstance = { instanceId, appId, frame, origin: spec.origin };
    shim.instances.add(inst);
    document.body.append(frame);
    return { instanceId, src: spec.src, direct, sandbox: spec.sandbox };
  },
  unmount(instanceId: string) {
    document.getElementById(instanceId)?.remove();
  },
  state() {
    return { errors, readies, hellos: shim.hellos };
  },
  BOOT_METHODS,
};

(globalThis as unknown as { graftTest: typeof api }).graftTest = api;
document.title = "ready";
