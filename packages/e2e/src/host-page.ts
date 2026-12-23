// The host page of the end-to-end tests: installs packages and mounts them through the host router, driven by
// Playwright through window.graftTest.
import { BOOT_METHODS } from "@graftweb/protocol";
import type { BootErrorReport } from "@graftweb/protocol";
import { createRegistry, memoryContentStore } from "../../host/src/registry/index.js";
import { createLoaderService, localStorageHints, swRuntime } from "../../host/src/runtime/index.js";
import type { LoaderTarget } from "../../host/src/runtime/index.js";
import { createRouter } from "../../host/src/rpc/index.js";

const registry = createRegistry({ store: memoryContentStore() });
// ?runtime=<origin template> runs the tests against another runtime origin, such as a deployed one.
const runtime = swRuntime({ origin: new URLSearchParams(location.search).get("runtime") ?? location.protocol + "//{app}." + location.host });
const loads = new Map<string, LoaderTarget>();
const errors: BootErrorReport[] = [];
const readies: string[] = [];
const loader = createLoaderService({
  registry, runtime, hints: localStorageHints(), hostOrigins: [location.origin],
  resolve: (c) => (c.kind === "app" ? loads.get(c.instanceId) : undefined),
  onError: (_c, r) => errors.push(r),
  onReady: (_c, h) => readies.push(h),
});
const router = createRouter({ window });
loader.register(router);
const hellos: { instanceId: string; role: string }[] = [];
const diags: { instanceId: string; messages: string[] }[] = [];
/** String messages any frame posts to this page (attack tests use them as a canary). */
const windowMessages: string[] = [];
addEventListener("message", (e) => { if (typeof e.data === "string") windowMessages.push(e.data); });
router.onChannel("*", (ev) => {
  if (ev.type === "connected") hellos.push({ instanceId: ev.instanceId, role: ev.role });
  if (ev.type === "diag") diags.push({ instanceId: ev.instanceId, messages: ev.items.map((i) => i.kind + ": " + i.message) });
});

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
    document.body.append(frame);
    router.attach({ instanceId, appId, version, window: frame.contentWindow, origin: spec.origin, frame });
    return { instanceId, src: spec.src, direct, sandbox: spec.sandbox };
  },
  unmount(instanceId: string) {
    document.getElementById(instanceId)?.remove();
  },
  state() {
    return { errors, readies, hellos, diags, windowMessages };
  },
  BOOT_METHODS,
};

(globalThis as unknown as { graftTest: typeof api }).graftTest = api;
document.title = "ready";
