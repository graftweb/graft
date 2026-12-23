/**
 * Svelte bindings for the app side (docs/design/04 §SDK.6.3): context helpers, stores, and
 * functions that clean up when the component that called them is destroyed.
 */
import { getContext, setContext } from "svelte";
import { readable, type Readable } from "svelte/store";
import type { AppContext, EventContext, ExposeOptions, GraftApp, Target } from "@graftweb/app";
import type { Contract, RemoteOf, SubscribeOptions } from "@graftweb/protocol";
import { untilDestroyed } from "./lifetime.js";

export const GRAFT_APP = Symbol("graft.app");

/** During a component's initialization: make the connected app available to its descendants. */
export function setGraft(app: GraftApp): GraftApp {
  return setContext(GRAFT_APP, app);
}

/** During a component's initialization: the app set above it. */
export function getGraft(): GraftApp {
  const app = getContext<GraftApp | undefined>(GRAFT_APP);
  if (!app) throw new Error("getGraft: no setGraft above this component");
  return app;
}

/**
 * The context map for mounting the root component with the app already connected:
 * mount(App, { target, context: graftContext(await connect()) }) (Svelte 5), or
 * new App({ target, context: graftContext(app) }) (Svelte 4).
 */
export function graftContext(app: GraftApp): Map<symbol, unknown> {
  return new Map([[GRAFT_APP, app]]);
}

/** app.context as a store that follows the host's updates (params, locale, theme). */
export function contextStore(app: GraftApp = getGraft()): Readable<AppContext> {
  return readable(app.context, (set) => {
    set(app.context);
    return app.onContext(set);
  });
}

/** A remote for the host or another app. */
export function remote<C extends Contract>(target: Target, contract: C, app?: GraftApp): RemoteOf<C>;
export function remote(target: Target, contract?: undefined, app?: GraftApp): ReturnType<GraftApp["remote"]>;
export function remote(target: Target, contract?: Contract, app: GraftApp = getGraft()): unknown {
  return contract ? app.remote(target, contract) : app.remote(target);
}

const nameOf = (e: string | { name: string }) => (typeof e === "string" ? e : e.name);

/** Subscribe; inside a component, until it is destroyed. Returns the unsubscribe function. */
export function onGraftEvent(event: string | { name: string }, fn: (payload: any, ev: EventContext) => unknown, opts?: SubscribeOptions, app: GraftApp = getGraft()): () => void {
  const sub = app.on(nameOf(event), fn, opts);
  return untilDestroyed(() => sub());
}

/** Expose a method; inside a component, until it is destroyed. Call app.ready() once registered. */
export function graftMethod(method: string | { name: string }, fn: (...args: any[]) => unknown, opts?: ExposeOptions, app: GraftApp = getGraft()): () => void {
  return untilDestroyed(app.expose(nameOf(method), fn, opts));
}

export type StorageDomainRef = "app" | { shared: string };

export interface StorageFileValue {
  /** undefined while loading or when the file does not exist */
  text: string | undefined;
  loading: boolean;
  error: unknown;
}

type FileLike = { exists(): Promise<boolean>; readText(): Promise<string>; writeText(t: string, o?: { createParents?: boolean }): Promise<unknown>; watch(cb: () => void): () => void };

/**
 * A text file in the app's storage, as a store; save() writes it. While the store has
 * subscribers, changes from elsewhere arrive through file.watch().
 */
export function storageFile(domain: StorageDomainRef, path: string, app: GraftApp = getGraft()): Readable<StorageFileValue> & { save(text: string): Promise<void> } {
  const shared = typeof domain === "string" ? undefined : domain.shared;
  let file: Promise<FileLike> | undefined;
  const open = () =>
    (file ??= (shared === undefined ? app.storage.app() : app.storage.shared(shared)).then((root) => (root as unknown as { file(p: string): FileLike }).file(path)));
  let push: ((v: StorageFileValue) => void) | undefined;
  let value: StorageFileValue = { text: undefined, loading: true, error: undefined };
  const set = (v: StorageFileValue) => {
    value = v;
    push?.(v);
  };
  const store = readable<StorageFileValue>(value, (s) => {
    push = s;
    s(value);
    let alive = true;
    let unwatch: (() => void) | undefined;
    const load = async (f: FileLike) => {
      const text = (await f.exists()) ? await f.readText() : undefined;
      if (alive) set({ text, loading: false, error: undefined });
    };
    open()
      .then(async (f) => {
        if (!alive) return;
        const sub = f.watch(() => void load(f).catch((error) => alive && set({ ...value, error })));
        unwatch = () => sub();
        await load(f);
      })
      .catch((error) => alive && set({ text: undefined, loading: false, error }));
    return () => {
      alive = false;
      push = undefined;
      unwatch?.();
    };
  });
  return {
    subscribe: store.subscribe,
    async save(text: string) {
      await (await open()).writeText(text, { createParents: true });
      set({ text, loading: false, error: undefined });
    },
  };
}

/**
 * Keep a client-side router and the host in step: report each location the store holds, and
 * navigate when the host asks. Inside a component, until it is destroyed.
 */
export function graftRouteSync(location: Readable<string>, navigate: (to: string) => void, app: GraftApp = getGraft()): () => void {
  const offRoute = location.subscribe((r) => app.reportRoute(r));
  const offNav = app.onNavigate((route) => navigate(route));
  return untilDestroyed(() => {
    offRoute();
    offNav();
  });
}
