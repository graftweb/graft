/**
 * Svelte bindings for the host side (docs/design/04 §SDK.6.3): context helpers, stores and
 * the graftApp action. Plain modules, for Svelte 4 and 5 alike.
 */
import { getContext, setContext } from "svelte";
import { readable, type Readable } from "svelte/store";
import type { AppInstance, AutoHeight, EventContext, ExposeOptions, FrameAttributes, GraftHost, InstanceState, MountOptions, SubscribeOptions } from "@graftweb/host";
import type { BindOptions } from "@graftweb/host/bind";
import { untilDestroyed } from "./lifetime.js";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export const GRAFT_HOST = Symbol("graft.host");

/** During a component's initialization: make host available to its descendants. */
export function setGraftHost(host: GraftHost): GraftHost {
  return setContext(GRAFT_HOST, host);
}

/** During a component's initialization: the host set above it. */
export function getGraftHost(): GraftHost {
  const host = getContext<GraftHost | undefined>(GRAFT_HOST);
  if (!host) throw new Error("getGraftHost: no setGraftHost above this component");
  return host;
}

/** The state of an instance, as a store. */
export function instanceState(instance: AppInstance | null | undefined): Readable<InstanceState | undefined> {
  return readable<InstanceState | undefined>(instance?.state, (set) => {
    if (!instance) return;
    set(instance.state);
    return instance.on("state", (s) => set(s));
  });
}

/** An instance by id, or the first of an app, as a store that follows instances being created and ended. */
export function instanceOf(appIdOrInstanceId: string, host: GraftHost = getGraftHost()): Readable<AppInstance | undefined> {
  const find = () => {
    const byId = host.instances.get(appIdOrInstanceId);
    if (byId) return byId;
    for (const i of host.instances.values()) if (i.appId === appIdOrInstanceId) return i;
    return undefined;
  };
  return readable<AppInstance | undefined>(find(), (set) => {
    set(find());
    return host.onLifecycle("instance", () => set(find()));
  });
}

/** Expose a host method; inside a component, until it is destroyed. Returns the unexpose function. */
export function hostMethod(name: string, fn: (...args: any[]) => unknown, opts?: ExposeOptions, host: GraftHost = getGraftHost()): () => void {
  return untilDestroyed(host.expose(name, fn, opts));
}

/** Subscribe to an event (from apps or the host); inside a component, until it is destroyed. */
export function onHostEvent(name: string, fn: (payload: any, ev: EventContext) => unknown, opts?: SubscribeOptions, host: GraftHost = getGraftHost()): () => void {
  const sub = host.on(name, fn, opts);
  return untilDestroyed(() => sub());
}

export interface GraftAppParams {
  host: GraftHost;
  appId: string;
  /** Launch parameters; a change goes to the running app as a graft.context event. */
  params?: Record<string, JsonValue>;
  /** Controlled route: a change asks the app to navigate. Not with bind. */
  route?: string;
  /** Bind the app's routes to a host path or query parameter while the element exists (docs/design/07). */
  bind?: BindOptions;
  /** "isolated": the app's navigations make no history entries. Not with bind. */
  history?: "isolated";
  /** Destroying the element hibernates the instance instead of ending it. */
  keepAlive?: boolean;
  /** Stable instance id; with keepAlive it defaults to the appId. */
  instanceId?: string;
  version?: string;
  title?: string;
  /**
   * The iframe's class and style (CSS property names, camelCase or kebab-case, to string values): a change applies to
   * the current frame and to frames made later for the instance (reload, resume after hibernation).
   */
  frame?: { className?: string; style?: Record<string, string> };
  /** Size the frame to the app's height, within { min, max } (MountOptions.autoHeight). Read at mount. */
  autoHeight?: boolean | AutoHeight;
  /** Restart a crashed instance up to this many times before onCrash. */
  autoRestart?: number;
  onReady?: (instance: AppInstance) => void;
  onStateChange?: (state: InstanceState, instance: AppInstance) => void;
  onRouteChange?: (route: string) => void;
  onAppError?: (error: { message: string; stack?: string }, instance: AppInstance) => void;
  /** The instance crashed (after autoRestart attempts); call instance.resume() to retry. */
  onCrash?: (error: unknown, instance: AppInstance) => void;
}

/**
 * An app instance in this element: <div use:graftApp={{ host, appId, params, route }} />.
 * The element gets data-graft-app and data-state; changes of params and route go to the instance;
 * a new appId or instanceId is a new instance; destroying the element ends (or, with keepAlive,
 * hibernates) it.
 */
/** MountOptions.frame from the params: title, and the frame's class and style (camelCase names become kebab-case). */
function frameOf(p: GraftAppParams): FrameAttributes {
  const out: FrameAttributes = {};
  if (p.title !== undefined) out.title = p.title;
  if (p.frame?.className) out.className = p.frame.className;
  if (p.frame?.style) {
    out.style = Object.fromEntries(Object.entries(p.frame.style).map(([k, v]) => [k.startsWith("--") ? k : k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()), v]));
  }
  return out;
}

/** What tells two bind options apart, besides the adapter: the options as JSON. */
const bindKey = (b: BindOptions | undefined) => (b ? JSON.stringify(b, (k, v) => (k === "adapter" || typeof v === "function" ? undefined : v)) : "");

export function graftApp(node: HTMLElement, params: GraftAppParams): { update(p: GraftAppParams): void; destroy(): void } {
  let current = params;
  let instance: AppInstance;
  let offs: (() => void)[] = [];
  let restarts = 0;
  // Binding changes run in order (a release waits for a bind still loading); pending counts those not done.
  let binding: Promise<unknown> = Promise.resolve();
  let pending = 0;

  const start = () => {
    const p = current;
    if (p.bind && p.route !== undefined) throw new TypeError("graftApp: a bound app's route comes from the host URL; give bind or route, not both");
    if (p.bind && p.history) throw new TypeError('graftApp: bind and history: "isolated" exclude each other');
    const opts: MountOptions = {};
    const instanceId = p.instanceId ?? (p.keepAlive ? p.appId : undefined);
    if (instanceId !== undefined) opts.instanceId = instanceId;
    if (p.params) opts.params = p.params;
    if (p.route !== undefined) opts.route = p.route;
    if (p.keepAlive) opts.keepAlive = true;
    if (p.version !== undefined) opts.version = p.version;
    if (p.bind) opts.bind = p.bind;
    if (p.history) opts.history = p.history;
    if (p.autoHeight) opts.autoHeight = p.autoHeight;
    opts.frame = frameOf(p);
    node.dataset.graftApp = p.appId;
    instance = p.host.mount(p.appId, node, opts);
    restarts = 0;
    const inst = instance;
    node.dataset.state = inst.state;
    offs = [
      inst.on("state", (s) => {
        node.dataset.state = s;
        current.onStateChange?.(s, inst);
        if (s === "ready") current.onReady?.(inst);
        if (s === "crashed")
          inst.ready.catch((e: unknown) => {
            if (restarts < (current.autoRestart ?? 0)) {
              restarts++;
              void inst.resume();
            } else current.onCrash?.(e ?? new Error("the app crashed"), inst);
          });
      }),
      inst.on("navigate", (r) => current.onRouteChange?.(r)),
      inst.on("error", (e) => current.onAppError?.(e, inst)),
    ];
  };
  const stop = (keepAlive: boolean) => {
    offs.forEach((off) => off());
    offs = [];
    const inst = instance;
    // A binding follows the element: it ends with it (after a bind still loading), the host URL left as it is.
    const end = () => {
      inst.binding?.release();
      void (keepAlive ? inst.hibernate() : inst.terminate("unmounted"));
    };
    if (pending) binding = binding.then(end, end);
    else end();
  };

  start();
  return {
    update(next) {
      const prev = current;
      current = next;
      if (next.host !== prev.host || next.appId !== prev.appId || next.instanceId !== prev.instanceId) {
        stop(!!prev.keepAlive);
        start();
        return;
      }
      if (bindKey(next.bind) !== bindKey(prev.bind) || next.bind?.adapter !== prev.bind?.adapter) {
        const bind = next.bind;
        const inst = instance;
        pending++;
        binding = binding
          .then<unknown>(() => (bind ? next.host.bindings.bind(inst, bind) : inst.binding?.release()))
          .catch((e: unknown) => current.onAppError?.({ message: String((e as Error)?.message ?? e) }, inst))
          .finally(() => pending--);
      }
      if (next.params && JSON.stringify(next.params) !== JSON.stringify(prev.params)) instance.setParams(next.params);
      const frame = frameOf(next);
      if (JSON.stringify(frame) !== JSON.stringify(instance.frameAttributes)) instance.setFrameAttributes(frame);
      if (next.route !== undefined && next.route !== prev.route && next.route !== instance.route) void instance.navigate(next.route);
    },
    destroy() {
      stop(!!current.keepAlive);
    },
  };
}

export { useHostHistoryAdapter } from "./bind.js";
export type { SvelteKitAdapterInput, SvelteKitNavigationLike } from "./bind.js";
