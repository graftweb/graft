/**
 * React bindings for the app side (docs/design/04 §SDK.6.2).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  connect,
  type AppContext,
  type ConnectOptions,
  type EventContext,
  type ExposeOptions,
  type GraftApp,
  type Target,
} from "@graftweb/app";
import type { Contract, RemoteOf, SubscribeOptions } from "@graftweb/protocol";

const AppCtx = createContext<GraftApp | null>(null);

export interface GraftProviderProps {
  options?: ConnectOptions;
  /** Use this app instead of connecting (tests, or an app connected elsewhere). */
  app?: GraftApp;
  /** Call app.ready() after the first render of the children (default true). */
  autoReady?: boolean;
  fallback?: ReactNode;
  errorFallback?: (error: unknown) => ReactNode;
  children?: ReactNode;
}

/**
 * Connects, then renders the children. Children's effects run before this component's, so
 * methods and subscriptions they register are in place when it calls app.ready().
 */
export function GraftProvider(props: GraftProviderProps): ReactNode {
  const [app, setApp] = useState<GraftApp | null>(props.app ?? null);
  const [error, setError] = useState<unknown>(undefined);
  const options = useRef(props.options);
  useEffect(() => {
    if (props.app) {
      setApp(props.app);
      return;
    }
    let cancelled = false;
    connect(options.current).then(
      (a) => !cancelled && setApp(a),
      (e) => !cancelled && setError(e),
    );
    return () => {
      cancelled = true;
    };
  }, [props.app]);
  useEffect(() => {
    if (app && props.autoReady !== false) app.ready();
  }, [app, props.autoReady]);
  if (error !== undefined) return props.errorFallback ? props.errorFallback(error) : null;
  if (!app) return props.fallback ?? null;
  return <AppCtx.Provider value={app}>{props.children}</AppCtx.Provider>;
}

/** The connected app of the nearest GraftProvider. */
export function useGraft(): GraftApp {
  const app = useContext(AppCtx);
  if (!app) throw new Error("useGraft: no GraftProvider above this component");
  return app;
}

/** app.context, re-rendering when the host sends a new one (params, locale, theme). */
export function useGraftContext(): AppContext {
  const app = useGraft();
  const [ctx, setCtx] = useState(app.context);
  useEffect(() => {
    setCtx(app.context);
    return app.onContext(setCtx);
  }, [app]);
  return ctx;
}

/** A remote for the host or another app, stable across renders. */
export function useRemote<C extends Contract>(target: Target, contract: C): RemoteOf<C>;
export function useRemote(target: Target): ReturnType<GraftApp["remote"]>;
export function useRemote(target: Target, contract?: Contract): unknown {
  const app = useGraft();
  const key = typeof target === "string" ? target : target.app + "/" + target.instance;
  return useMemo(() => (contract ? app.remote(target, contract) : app.remote(target)), [app, key, contract]);
}

function eventName(e: string | { name: string }): string {
  return typeof e === "string" ? e : e.name;
}

/** Subscribe while mounted; the handler may change between renders. */
export function useGraftEvent(event: string | { name: string }, fn: (payload: any, ev: EventContext) => unknown, opts?: SubscribeOptions): void {
  const app = useGraft();
  const ref = useRef(fn);
  ref.current = fn;
  const name = eventName(event);
  const key = JSON.stringify(opts ?? {});
  useEffect(() => {
    const sub = app.on(name, (p, ev) => ref.current(p, ev), opts);
    return () => sub();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app, name, key]);
}

/** Expose a method while mounted; register it in a component rendered inside GraftProvider so it exists before ready(). */
export function useGraftMethod(method: string | { name: string }, fn: (...args: any[]) => unknown, opts?: ExposeOptions): void {
  const app = useGraft();
  const ref = useRef(fn);
  ref.current = fn;
  const name = eventName(method);
  const allow = opts?.allow === undefined ? undefined : JSON.stringify(opts.allow);
  useEffect(() => {
    return app.expose(name, (...args: unknown[]) => ref.current(...args), opts);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app, name, allow]);
}

export type StorageDomainRef = "app" | { shared: string };

export interface StorageFileState {
  loading: boolean;
  error: unknown;
}

/**
 * A text file in the app's storage: its content (undefined while loading or when it does not
 * exist), a save function, and the state. Changes from elsewhere (another instance, tab or app)
 * are picked up through file.watch() (docs/design/03 §3.10).
 */
export function useStorageFile(domain: StorageDomainRef, path: string): [string | undefined, (text: string) => Promise<void>, StorageFileState] {
  const app = useGraft();
  const [text, setText] = useState<string | undefined>(undefined);
  const [state, setState] = useState<StorageFileState>({ loading: true, error: undefined });
  const fileRef = useRef<Awaited<ReturnType<typeof openFile>> | null>(null);
  const shared = typeof domain === "string" ? undefined : domain.shared;

  useEffect(() => {
    let alive = true;
    let unwatch: (() => void) | undefined;
    setState({ loading: true, error: undefined });
    const load = async (file: NonNullable<typeof fileRef.current>) => {
      const exists = await file.exists();
      const value = exists ? await file.readText() : undefined;
      if (alive) {
        setText(value);
        setState({ loading: false, error: undefined });
      }
    };
    openFile(app, shared, path)
      .then(async (file) => {
        if (!alive) return;
        fileRef.current = file;
        const sub = file.watch(() => void load(file).catch((e) => alive && setState({ loading: false, error: e })));
        unwatch = () => sub();
        await load(file);
      })
      .catch((e) => alive && setState({ loading: false, error: e }));
    return () => {
      alive = false;
      fileRef.current = null;
      unwatch?.();
    };
  }, [app, shared, path]);

  const save = useCallback(
    async (value: string) => {
      const file = fileRef.current ?? (await openFile(app, shared, path));
      await file.writeText(value, { createParents: true });
      setText(value);
    },
    [app, shared, path],
  );
  return [text, save, state];
}

async function openFile(app: GraftApp, shared: string | undefined, path: string) {
  const root = shared === undefined ? await app.storage.app() : await app.storage.shared(shared);
  return root.file(path);
}

/**
 * Keep a client-side router and the host in step: report the router's location, and let the
 * host navigate in place (instance.navigate). With react-router:
 *
 *   const location = useLocation(); const navigate = useNavigate();
 *   useGraftRouteSync(location.pathname + location.search + location.hash, navigate);
 */
export function useGraftRouteSync(location: string, navigate: (to: string) => void): void {
  const app = useGraft();
  const nav = useRef(navigate);
  nav.current = navigate;
  useEffect(() => {
    app.reportRoute(location);
  }, [app, location]);
  useEffect(() => app.onNavigate((route) => nav.current(route)), [app]);
}
