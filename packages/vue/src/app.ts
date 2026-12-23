/**
 * Vue bindings for the app side (docs/design/04 §SDK.6.3), the counterpart of @graftweb/react/app.
 */
import {
  defineComponent,
  h,
  inject,
  onBeforeUnmount,
  onMounted,
  provide,
  ref,
  shallowRef,
  watch,
  type InjectionKey,
  type PropType,
  type Ref,
  type SlotsType,
  type VNode,
} from "vue";
import { connect, type AppContext, type ConnectOptions, type EventContext, type ExposeOptions, type GraftApp, type Target } from "@graftweb/app";
import type { Contract, RemoteOf, SubscribeOptions } from "@graftweb/protocol";

export const GRAFT_APP: InjectionKey<GraftApp> = Symbol("graft.app");

/** Make a connected app available to this component's descendants (useGraft). */
export function provideGraft(app: GraftApp): void {
  provide(GRAFT_APP, app);
}

/** The connected app provided above this component. */
export function useGraft(): GraftApp {
  const app = inject(GRAFT_APP, null);
  if (!app) throw new Error("useGraft: no GraftProvider (or provideGraft) above this component");
  return app;
}

/**
 * Connects, provides the app and renders the default slot. A parent's mounted hook runs after
 * its children's, so methods and subscriptions the children register in setup are in place
 * when it calls app.ready() (autoReady, default true). Slots: fallback, error({ error }).
 */
export const GraftProvider = defineComponent({
  name: "GraftProvider",
  props: {
    options: { type: Object as PropType<ConnectOptions>, default: undefined },
    app: { type: Object as PropType<GraftApp>, default: undefined },
    autoReady: { type: Boolean, default: true },
  },
  slots: Object as SlotsType<{ default?: () => VNode[]; fallback?: () => VNode[]; error?: (p: { error: unknown }) => VNode[] }>,
  setup(props, { slots }) {
    const app = shallowRef<GraftApp | null>(props.app ?? null);
    const error = shallowRef<unknown>(undefined);
    let alive = true;
    if (!props.app)
      connect(props.options).then(
        (a) => alive && (app.value = a),
        (e) => alive && (error.value = e),
      );
    onBeforeUnmount(() => (alive = false));
    return () => {
      if (error.value !== undefined) return slots.error?.({ error: error.value }) ?? null;
      if (!app.value) return slots.fallback?.() ?? null;
      return h(ProvideApp, { app: app.value, autoReady: props.autoReady }, () => slots.default?.());
    };
  },
});

/** Provides the app to its slot and calls ready() once the slot is mounted. */
const ProvideApp = defineComponent({
  name: "GraftProvide",
  props: { app: { type: Object as PropType<GraftApp>, required: true }, autoReady: { type: Boolean, default: true } },
  setup(props, { slots }) {
    provide(GRAFT_APP, props.app);
    // A parent's mounted hook runs after its children's: their methods are registered by now.
    onMounted(() => props.autoReady && props.app.ready());
    return () => slots.default?.();
  },
});

/** app.context as a ref that follows the host's updates (params, locale, theme). */
export function useGraftContext(): Ref<AppContext> {
  const app = useGraft();
  const ctx = shallowRef(app.context);
  onBeforeUnmount(app.onContext((c) => (ctx.value = c)));
  return ctx;
}

/** A remote for the host or another app. */
export function useRemote<C extends Contract>(target: Target, contract: C): RemoteOf<C>;
export function useRemote(target: Target): ReturnType<GraftApp["remote"]>;
export function useRemote(target: Target, contract?: Contract): unknown {
  const app = useGraft();
  return contract ? app.remote(target, contract) : app.remote(target);
}

const nameOf = (e: string | { name: string }) => (typeof e === "string" ? e : e.name);

/** Subscribe while the component is mounted. */
export function useGraftEvent(event: string | { name: string }, fn: (payload: any, ev: EventContext) => unknown, opts?: SubscribeOptions): void {
  const app = useGraft();
  const sub = app.on(nameOf(event), (p, ev) => fn(p, ev), opts);
  onBeforeUnmount(() => sub());
}

/** Expose a method while the component is mounted (registered in setup, so before ready()). */
export function useGraftMethod(method: string | { name: string }, fn: (...args: any[]) => unknown, opts?: ExposeOptions): void {
  const app = useGraft();
  onBeforeUnmount(app.expose(nameOf(method), (...args: unknown[]) => fn(...args), opts));
}

export type StorageDomainRef = "app" | { shared: string };

/**
 * A text file in the app's storage: its content (undefined while loading or when it does not
 * exist), save(), loading and error. Changes from elsewhere arrive through file.watch().
 */
export function useStorageFile(domain: StorageDomainRef, path: string): { text: Ref<string | undefined>; save: (text: string) => Promise<void>; loading: Ref<boolean>; error: Ref<unknown> } {
  const app = useGraft();
  const text = ref<string | undefined>(undefined);
  const loading = ref(true);
  const error = shallowRef<unknown>(undefined);
  const shared = typeof domain === "string" ? undefined : domain.shared;
  let alive = true;
  let unwatch: (() => void) | undefined;
  type FileLike = { exists(): Promise<boolean>; readText(): Promise<string>; writeText(t: string, o?: { createParents?: boolean }): Promise<unknown>; watch(cb: () => void): () => void };
  const open = async (): Promise<FileLike> => {
    const root = shared === undefined ? await app.storage.app() : await app.storage.shared(shared);
    return (root as unknown as { file(p: string): FileLike }).file(path);
  };
  const filePromise = open();
  const load = async (file: FileLike) => {
    const value = (await file.exists()) ? await file.readText() : undefined;
    if (!alive) return;
    text.value = value;
    loading.value = false;
    error.value = undefined;
  };
  filePromise
    .then(async (file) => {
      if (!alive) return;
      const sub = file.watch(() => void load(file).catch((e) => alive && (error.value = e)));
      unwatch = () => sub();
      await load(file);
    })
    .catch((e) => {
      if (!alive) return;
      error.value = e;
      loading.value = false;
    });
  onBeforeUnmount(() => {
    alive = false;
    unwatch?.();
  });
  const save = async (value: string) => {
    const file = await filePromise;
    await file.writeText(value, { createParents: true });
    text.value = value;
  };
  return { text, save, loading, error };
}

/** The part of vue-router's Router used here (no dependency on vue-router). */
export interface RouterLike {
  currentRoute: Ref<{ fullPath: string }>;
  push(to: string): unknown;
}

/** Keep vue-router and the host in step: report the route, and navigate when the host asks. */
export function useGraftRouteSync(router: RouterLike): void {
  const app = useGraft();
  watch(() => router.currentRoute.value.fullPath, (p) => app.reportRoute(p), { immediate: true });
  onBeforeUnmount(app.onNavigate((route) => void router.push(route)));
}
