/**
 * React bindings for the host side (docs/design/04 §SDK.6.1).
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  createHost,
  type AppInstance,
  type AutoHeight,
  type CreateHostOptions,
  type EventContext,
  type ExposeOptions,
  type FrameAttributes,
  type GraftHost,
  type InstanceState,
  type MountOptions,
  type SubscribeOptions,
} from "@graftweb/host";
import type { BindOptions } from "@graftweb/host/bind";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

const HostContext = createContext<GraftHost | null>(null);

export interface GraftHostProviderProps {
  /** Options for createHost; read once, when the provider mounts. */
  options?: CreateHostOptions;
  /** A host created elsewhere (the provider does not dispose it). */
  host?: GraftHost;
  /** Shown while the host is being created. */
  fallback?: ReactNode;
  /** Shown if creating the host fails. */
  errorFallback?: (error: unknown) => ReactNode;
  children?: ReactNode;
}

/** Creates the host once and disposes it when the provider unmounts. */
export function GraftHostProvider(props: GraftHostProviderProps): ReactNode {
  const [host, setHost] = useState<GraftHost | null>(props.host ?? null);
  const [error, setError] = useState<unknown>(undefined);
  const optionsRef = useRef(props.options);
  useEffect(() => {
    if (props.host) {
      setHost(props.host);
      return;
    }
    const options = optionsRef.current;
    if (!options) {
      setError(new TypeError("GraftHostProvider needs options or host"));
      return;
    }
    let cancelled = false;
    let created: GraftHost | null = null;
    createHost(options).then(
      (h) => {
        created = h;
        if (cancelled) void h.dispose();
        else setHost(h);
      },
      (e) => !cancelled && setError(e),
    );
    return () => {
      cancelled = true;
      if (created) void created.dispose();
    };
  }, [props.host]);
  if (error !== undefined) return props.errorFallback ? props.errorFallback(error) : null;
  if (!host) return props.fallback ?? null;
  return <HostContext.Provider value={host}>{props.children}</HostContext.Provider>;
}

/** The host of the nearest GraftHostProvider. */
export function useGraftHost(): GraftHost {
  const host = useContext(HostContext);
  if (!host) throw new Error("useGraftHost: no GraftHostProvider above this component");
  return host;
}

/** The state of an instance, re-rendering when it changes. */
export function useInstanceState(instance: AppInstance | null | undefined): InstanceState | undefined {
  const [state, setState] = useState<InstanceState | undefined>(instance?.state);
  useEffect(() => {
    if (!instance) {
      setState(undefined);
      return;
    }
    setState(instance.state);
    return instance.on("state", (s) => setState(s));
  }, [instance]);
  return state;
}

/** An instance by id, or the first of an app; follows instances being created and ended. */
export function useInstance(appIdOrInstanceId: string): { instance: AppInstance | undefined; state: InstanceState | undefined } {
  const host = useGraftHost();
  const find = useCallback(() => {
    const byId = host.instances.get(appIdOrInstanceId);
    if (byId) return byId;
    for (const i of host.instances.values()) if (i.appId === appIdOrInstanceId) return i;
    return undefined;
  }, [host, appIdOrInstanceId]);
  const [instance, setInstance] = useState<AppInstance | undefined>(find);
  useEffect(() => {
    setInstance(find());
    return host.onLifecycle("instance", () => setInstance(find()));
  }, [host, find]);
  const state = useInstanceState(instance);
  return { instance, state };
}

/** Expose a host method while the component is mounted; always calls the latest fn. */
export function useHostMethod(name: string, fn: (...args: any[]) => unknown, opts?: ExposeOptions): void {
  const host = useGraftHost();
  const ref = useRef(fn);
  ref.current = fn;
  const allow = opts?.allow === undefined ? undefined : JSON.stringify(opts.allow);
  useEffect(() => {
    return host.expose(name, (...args: unknown[]) => ref.current(...args), opts);
    // opts is compared through its allow list
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, name, allow]);
}

/** Subscribe to an event (from apps or the host) while the component is mounted. */
export function useHostEvent(name: string, fn: (payload: any, ev: EventContext) => unknown, opts?: SubscribeOptions): void {
  const host = useGraftHost();
  const ref = useRef(fn);
  ref.current = fn;
  const key = JSON.stringify(opts ?? {});
  useEffect(() => {
    const sub = host.on(name, (p, ev) => ref.current(p, ev), opts);
    return () => sub();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, name, key]);
}

export interface GraftAppProps {
  appId: string;
  /** Launch parameters; a change goes to the running app as a graft.context event. */
  params?: Record<string, JsonValue>;
  /** Controlled route: a change asks the app to navigate (instance.navigate). Not with bind. */
  route?: string;
  /**
   * Bind the app's routes to a host path or query parameter (docs/design/07): { path: "/products", adapter } or
   * { param: "panel" }. The binding lasts while the component is mounted; a change of its options binds again.
   */
  bind?: BindOptions;
  /** "isolated": the app's navigations make no history entries. Not with bind. */
  history?: "isolated";
  /** The app changed its route (instance.on("navigate")). */
  onRouteChange?: (route: string) => void;
  /** Unmounting hibernates the instance instead of ending it; mounting again resumes it. */
  keepAlive?: boolean;
  /** Stable instance id; with keepAlive it defaults to the appId. */
  instanceId?: string;
  version?: string;
  /** Shown over the frame until the app is ready. */
  fallback?: ReactNode;
  /** Shown when the instance crashed; retry() starts it again. */
  errorFallback?: (error: unknown, retry: () => void) => ReactNode;
  /** Restart a crashed instance up to this many times before showing errorFallback. */
  autoRestart?: number;
  onReady?: (instance: AppInstance) => void;
  onStateChange?: (state: InstanceState, instance: AppInstance) => void;
  onAppError?: (error: { message: string; stack?: string }, instance: AppInstance) => void;
  title?: string;
  /** Size the frame to the app's height, within { min, max } (MountOptions.autoHeight). Read at mount. */
  autoHeight?: boolean | AutoHeight;
  /** The root element's class and style; frame for the app's iframe itself. */
  className?: string;
  style?: CSSProperties;
  /**
   * The iframe's class and style (CSS property names, camelCase or kebab-case, to string values): a change applies to
   * the current frame and to frames made later for the instance (reload, resume after hibernation).
   */
  frame?: { className?: string; style?: Record<string, string> };
}

/** MountOptions.frame from the props. */
function frameOf(p: GraftAppProps): FrameAttributes {
  const out: FrameAttributes = {};
  if (p.title !== undefined) out.title = p.title;
  if (p.frame?.className) out.className = p.frame.className;
  if (p.frame?.style) {
    out.style = Object.fromEntries(Object.entries(p.frame.style).map(([k, v]) => [k.startsWith("--") ? k : k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()), v]));
  }
  return out;
}

/** Instances whose component unmounted; ended after a tick unless a remount takes them back (StrictMode). */
const parting = new Map<AppInstance, ReturnType<typeof setTimeout>>();

function part(instance: AppInstance, keepAlive: boolean, binding: Promise<unknown>): void {
  parting.set(
    instance,
    setTimeout(() => {
      parting.delete(instance);
      // A binding follows the component: it ends with it (after a bind still loading), the host URL left as it is.
      const end = () => {
        instance.binding?.release();
        void (keepAlive ? instance.hibernate() : instance.terminate("unmounted"));
      };
      void binding.then(end, end);
    }, 0),
  );
}

/** What tells two bind options apart, besides the adapter: the options as JSON. */
const bindKey = (b: BindOptions | undefined) => (b ? JSON.stringify(b, (k, v) => (k === "adapter" || typeof v === "function" ? undefined : v)) : "");

function reclaim(instance: AppInstance | null): boolean {
  if (!instance) return false;
  const t = parting.get(instance);
  if (t === undefined) return false;
  clearTimeout(t);
  parting.delete(instance);
  return true;
}

/** An app instance in a container that fills this element (docs/design/04 §SDK.6.1). */
export function GraftApp(props: GraftAppProps): ReactNode {
  if (props.bind && props.route !== undefined) throw new TypeError("<GraftApp>: a bound app's route comes from the host URL; give bind or route, not both");
  if (props.bind && props.history) throw new TypeError('<GraftApp>: bind and history="isolated" exclude each other');
  const host = useGraftHost();
  const container = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<AppInstance | null>(null);
  const restarts = useRef(0);
  const [instance, setInstance] = useState<AppInstance | null>(null);
  const [failure, setFailure] = useState<unknown>(undefined);
  const latest = useRef(props);
  latest.current = props;
  const instanceId = props.instanceId ?? (props.keepAlive ? props.appId : undefined);
  // Binding changes run in order: a release waits for a bind still loading.
  const binding = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    const el = container.current;
    if (!el) return;
    let inst = instanceRef.current;
    if (inst && inst.appId === props.appId && inst.state !== "terminated" && reclaim(inst)) {
      // StrictMode's second mount, or a quick remount: keep the instance.
      if (inst.container !== el) void inst.moveTo(el);
    } else {
      const opts: MountOptions = {};
      if (instanceId !== undefined) opts.instanceId = instanceId;
      if (props.params) opts.params = props.params;
      if (props.route !== undefined) opts.route = props.route;
      if (props.keepAlive) opts.keepAlive = true;
      if (props.version !== undefined) opts.version = props.version;
      if (props.bind) opts.bind = props.bind;
      if (props.history) opts.history = props.history;
      if (props.autoHeight) opts.autoHeight = props.autoHeight;
      opts.frame = frameOf(props);
      inst = host.mount(props.appId, el, opts);
      instanceRef.current = inst;
      restarts.current = 0;
    }
    const current = inst;
    setInstance(current);
    setFailure(undefined);
    const offs = [
      current.on("state", (s) => {
        latest.current.onStateChange?.(s, current);
        if (s === "ready") {
          setFailure(undefined);
          latest.current.onReady?.(current);
        }
        if (s === "crashed") {
          current.ready.catch((e: unknown) => {
            if (restarts.current < (latest.current.autoRestart ?? 0)) {
              restarts.current++;
              void current.resume();
            } else {
              setFailure(e ?? new Error("the app crashed"));
            }
          });
        }
      }),
      current.on("navigate", (r) => latest.current.onRouteChange?.(r)),
      current.on("error", (e) => latest.current.onAppError?.(e, current)),
    ];
    return () => {
      offs.forEach((off) => off());
      part(current, !!latest.current.keepAlive, binding.current);
    };
    // A different app or instance id is a different instance; other props are applied below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, props.appId, instanceId]);

  const paramsKey = props.params === undefined ? undefined : JSON.stringify(props.params);
  const firstParams = useRef(true);
  useEffect(() => {
    if (firstParams.current) {
      firstParams.current = false;
      return;
    }
    if (instance && props.params) instance.setParams(props.params);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paramsKey]);

  useEffect(() => {
    if (instance && props.route !== undefined && props.route !== instance.route) void instance.navigate(props.route);
  }, [instance, props.route]);

  // Frame attributes that changed while mounted (the mount gave the first ones; a reclaimed instance gets these).
  const frameKey = JSON.stringify(frameOf(props));
  useEffect(() => {
    if (instance && JSON.stringify(instance.frameAttributes) !== frameKey) instance.setFrameAttributes(frameOf(latest.current));
  }, [instance, frameKey]);

  // Bind options that changed while mounted: bind again (or release). The mount bound the first ones.
  const bound = useRef<{ key: string; adapter: unknown } | null>(null);
  const key = bindKey(props.bind);
  const adapter = props.bind?.adapter;
  useEffect(() => {
    if (!instance) return;
    const prev = bound.current;
    bound.current = { key, adapter };
    if (prev === null || (prev.key === key && prev.adapter === adapter)) return;
    const bind = latest.current.bind;
    binding.current = binding.current
      .then<unknown>(() => (bind ? host.bindings.bind(instance, bind) : instance.binding?.release()))
      .catch((e: unknown) => latest.current.onAppError?.({ message: String((e as Error)?.message ?? e) }, instance));
  }, [host, instance, key, adapter]);

  const state = useInstanceState(instance);
  const retry = useCallback(() => {
    setFailure(undefined);
    restarts.current = 0;
    void instanceRef.current?.resume();
  }, []);

  const overlay: CSSProperties = { position: "absolute", inset: 0 };
  // The root takes className and style as they are (absolute, fixed, grid placement, …): the fallbacks are
  // placed against a box of their own inside it.
  return (
    <div className={props.className} style={props.style} data-graft-app={props.appId} data-state={state}>
      <div style={{ position: "relative", width: "100%", height: "100%" }}>
        <div ref={container} style={{ width: "100%", height: "100%" }} />
        {failure !== undefined && props.errorFallback ? (
          <div style={overlay}>{props.errorFallback(failure, retry)}</div>
        ) : state !== "ready" && props.fallback !== undefined ? (
          <div style={overlay}>{props.fallback}</div>
        ) : null}
      </div>
    </div>
  );
}

export { useHostHistoryAdapter } from "./bind.js";
export type { HostHistoryAdapterInput, RouterLocationLike } from "./bind.js";
export { useNextHistoryAdapter } from "./next.js";
export type { NextHistoryAdapterInput } from "./next.js";
