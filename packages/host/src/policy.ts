import type { AppId, InstanceId, RouterPolicy, Source, Target } from "./deps.js";
import type { SharedStoragePolicy } from "./storage/service.js";
import type { Grant } from "./registry/registry.js";
import type { HostNavigationTarget, ResolvedManifest } from "@graftweb/protocol";

export type { SharedStoragePolicy } from "./storage/service.js";

/** An app asks the host to navigate its page (app.navigateHost). */
export interface NavigateRequest {
  /** As the app gave it: a host path, or an app's route ("/" when it gave none). */
  to: string | { app: AppId; route: string };
  /**
   * The host URL to go to: the path itself, or for an app's route the URL the app's route binding on this page maps
   * it to (binding.hostUrlFor); null when no binding of that app maps it, so the host maps it itself.
   */
  hostUrl: string | null;
  newTab: boolean;
  replace: boolean;
}

export interface HostPolicy {
  defaultMethodAccess?: "host-only" | "open";
  defaultEventAccess?: "open" | "host-only";
  defaultWaitableEventAccess?: "host-only" | "open";
  wildcardSource?: boolean;
  maxTimeoutMs?: number;
  callTimeoutMs?: number;
  readyTimeoutMs?: number;
  /** Live instances above this are hibernated, least recently used first (docs/design/04 §SDK.8.4). */
  maxLiveInstances?: number;
  /** Hidden page for this long: hibernate every background instance that is not keepAlive. */
  hiddenHibernateMs?: number;
  suspendTimeoutMs?: number;
  /**
   * Whether caller may call method of target, above allow lists and exports. It may answer with a promise: the call
   * waits for it within its deadline (E_TIMEOUT past it). Anything but true or false refuses the call and is logged.
   */
  canCall?: (caller: Source, target: Target, method: string) => boolean | Promise<boolean>;
  /**
   * Whether subscriber may receive event from source. Synchronous, because it is asked on every delivery: anything
   * but true or false, a promise included, refuses and is logged.
   */
  canSubscribe?: (subscriber: Source, source: Source | AppId, event: string) => boolean;
  /**
   * What to grant of what a manifest asks for (docs/design/01 §2.4), at every install and publish of a version;
   * previous is the app's grant until then, undefined at its first install. May ask a server or the user. The
   * install's grant option overrides fields of the result. Default: everything the manifest asks for
   * (requestedGrant). host.apps.setGrant changes a grant later.
   */
  decideGrant?: (manifest: ResolvedManifest, previous: Grant | undefined) => Grant | Promise<Grant>;
  /**
   * An app asks the host to navigate its page (app.navigateHost): navigate, with the host's router, and answer true,
   * or answer false to refuse (the app gets E_ACCESS_DENIED). Graft itself does not navigate. May ask the user: the
   * request has no deadline. Without it, apps are told the host does not navigate for them (no "navigate-host"
   * capability; E_UNSUPPORTED_OPERATION).
   */
  onNavigateRequest?: (req: NavigateRequest, caller: Source) => boolean | Promise<boolean>;
  /** May the host start or wake this app because something called it or sent it a wakeOn event? */
  onDemand?: (appId: AppId, instanceId?: InstanceId) => boolean;
  /** Second mount of an app whose manifest says instances.multiple: false. */
  singleInstance?: "reuse" | "reject";
  sharedStorage?: SharedStoragePolicy;
  /** Default quotas, and the most a manifest's storage.quota is granted (maxRequest, default: app) (docs/design/03 §3.9). */
  storageQuota?: { app?: number; shared?: number; maxRequest?: number };
  /** Largest message an app document may send, by its estimated clone size; transferred buffers do not count (docs/design/02 §7.4). */
  maxMessageBytes?: number;
  /**
   * The browser enforces each app's CSP, not only its service worker: frames carry the CSP in their csp attribute
   * (CSP Embedded Enforcement, Chromium only), so an app that rewrites its service worker still cannot connect
   * beyond what it was granted (docs/design/01 §6.3). Default true; false is the way out for a runtime origin whose
   * pages carry a CSP of their own that is not as strict.
   */
  enforceCsp?: boolean;
  /**
   * The watchdog (docs/design/04 §SDK.8.4): an app document that leaves a ping unanswered for timeoutMs (default
   * 10 000; 0 turns the watchdog off) is unresponsive: its main thread is stuck or busy. The instance reports it
   * (on("unresponsive"), onLifecycle("unresponsive")) and, when it answers again, on("responsive"). action
   * "terminate" also terminates it; the default "report" leaves the decision to the host, because a busy app may
   * still finish and terminating loses what it has not saved.
   */
  watchdog?: { timeoutMs?: number; action?: "report" | "terminate" };
  /**
   * Which apps host.openTab may run in a tab of its own, where the browser blocks the runtime origin's storage in
   * frames (docs/guide/runtime-unsupported.md): "off" (default), a list of app ids, or "all". An app in a tab is
   * not sandboxed: it can navigate the host page away (reverse tabnabbing), so allow only apps you trust.
   */
  tabMode?: "off" | "all" | AppId[];
}

export interface ResolvedPolicy extends Required<Omit<HostPolicy, "canCall" | "canSubscribe" | "onDemand" | "decideGrant" | "onNavigateRequest" | "watchdog" | "tabMode">> {
  tabMode: "off" | "all" | AppId[];
  watchdog: { timeoutMs: number; action: "report" | "terminate" };
  canCall?: HostPolicy["canCall"];
  canSubscribe?: HostPolicy["canSubscribe"];
  onDemand?: HostPolicy["onDemand"];
  decideGrant?: HostPolicy["decideGrant"];
  onNavigateRequest?: HostPolicy["onNavigateRequest"];
}

const MiB = 2 ** 20;

/** Defaults of docs/design/04 §SDK.3.1, with fewer live instances on small devices. */
export function resolvePolicy(policy: HostPolicy = {}, deviceMemory?: number): ResolvedPolicy {
  const small = deviceMemory !== undefined && deviceMemory <= 4;
  const resolved: ResolvedPolicy = {
    defaultMethodAccess: policy.defaultMethodAccess ?? "host-only",
    defaultEventAccess: policy.defaultEventAccess ?? "open",
    defaultWaitableEventAccess: policy.defaultWaitableEventAccess ?? "host-only",
    wildcardSource: policy.wildcardSource ?? true,
    maxTimeoutMs: policy.maxTimeoutMs ?? 120_000,
    callTimeoutMs: policy.callTimeoutMs ?? 30_000,
    readyTimeoutMs: policy.readyTimeoutMs ?? 15_000,
    maxLiveInstances: policy.maxLiveInstances ?? (small ? 3 : 8),
    hiddenHibernateMs: policy.hiddenHibernateMs ?? 10 * 60_000,
    suspendTimeoutMs: policy.suspendTimeoutMs ?? 3_000,
    singleInstance: policy.singleInstance ?? "reuse",
    sharedStorage: policy.sharedStorage ?? "acl",
    storageQuota: {
      app: policy.storageQuota?.app ?? 100 * MiB,
      shared: policy.storageQuota?.shared ?? 500 * MiB,
      maxRequest: policy.storageQuota?.maxRequest ?? policy.storageQuota?.app ?? 100 * MiB,
    },
    maxMessageBytes: policy.maxMessageBytes ?? 64 * MiB,
    enforceCsp: policy.enforceCsp ?? true,
    watchdog: { timeoutMs: policy.watchdog?.timeoutMs ?? 10_000, action: policy.watchdog?.action ?? "report" },
    tabMode: Array.isArray(policy.tabMode) ? [...policy.tabMode] : (policy.tabMode ?? "off"),
  };
  if (policy.canCall) resolved.canCall = policy.canCall;
  if (policy.canSubscribe) resolved.canSubscribe = policy.canSubscribe;
  if (policy.onDemand) resolved.onDemand = policy.onDemand;
  if (policy.decideGrant !== undefined) {
    if (typeof policy.decideGrant !== "function") throw new TypeError("decideGrant must be a function");
    resolved.decideGrant = policy.decideGrant;
  }
  if (policy.onNavigateRequest !== undefined) {
    if (typeof policy.onNavigateRequest !== "function") throw new TypeError("onNavigateRequest must be a function");
    resolved.onNavigateRequest = policy.onNavigateRequest;
  }
  if (resolved.maxLiveInstances < 1) throw new RangeError("maxLiveInstances must be at least 1");
  if (!(resolved.maxMessageBytes > 0)) throw new RangeError("maxMessageBytes must be positive");
  if (!(resolved.watchdog.timeoutMs >= 0)) throw new RangeError("watchdog.timeoutMs must be 0 or more");
  if (resolved.watchdog.action !== "report" && resolved.watchdog.action !== "terminate") throw new RangeError('watchdog.action must be "report" or "terminate"');
  const tm = resolved.tabMode;
  if (!(tm === "off" || tm === "all" || (Array.isArray(tm) && tm.every((id) => typeof id === "string")))) throw new RangeError('tabMode must be "off", "all" or a list of app ids');
  if (resolved.callTimeoutMs > resolved.maxTimeoutMs) resolved.callTimeoutMs = resolved.maxTimeoutMs;
  return resolved;
}

/** The part of the policy the router enforces. */
export function routerPolicy(p: ResolvedPolicy): RouterPolicy {
  const r: RouterPolicy = {
    defaultMethodAccess: p.defaultMethodAccess,
    defaultEventAccess: p.defaultEventAccess,
    defaultWaitableEventAccess: p.defaultWaitableEventAccess,
    wildcardSource: p.wildcardSource,
    maxTimeoutMs: p.maxTimeoutMs,
    callTimeoutMs: p.callTimeoutMs,
  };
  if (p.canCall) r.canCall = p.canCall;
  if (p.canSubscribe) r.canSubscribe = p.canSubscribe;
  return r;
}
