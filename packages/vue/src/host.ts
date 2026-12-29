/**
 * Vue bindings for the host side (docs/design/04 §SDK.6.3), the counterpart of @graftweb/react/host.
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
  type ShallowRef,
  type SlotsType,
  type VNode,
} from "vue";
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

export const GRAFT_HOST: InjectionKey<GraftHost> = Symbol("graft.host");

/** Make a host available to this component's descendants (useGraftHost). */
export function provideGraftHost(host: GraftHost): void {
  provide(GRAFT_HOST, host);
}

/** The host provided above this component. */
export function useGraftHost(): GraftHost {
  const host = inject(GRAFT_HOST, null);
  if (!host) throw new Error("useGraftHost: no GraftHostProvider (or provideGraftHost) above this component");
  return host;
}

/**
 * Creates the host once (or takes `host`), provides it, and renders the default slot when
 * it is ready; disposes a host it created when unmounted. Slots: fallback, error({ error }).
 */
export const GraftHostProvider = defineComponent({
  name: "GraftHostProvider",
  props: {
    options: { type: Object as PropType<CreateHostOptions>, default: undefined },
    host: { type: Object as PropType<GraftHost>, default: undefined },
  },
  slots: Object as SlotsType<{ default?: () => VNode[]; fallback?: () => VNode[]; error?: (p: { error: unknown }) => VNode[] }>,
  setup(props, { slots }) {
    const host = shallowRef<GraftHost | null>(props.host ?? null);
    const error = shallowRef<unknown>(undefined);
    let created: GraftHost | null = null;
    let alive = true;
    if (!props.host) {
      if (!props.options) error.value = new TypeError("GraftHostProvider needs options or host");
      else
        createHost(props.options).then(
          (hh) => {
            created = hh;
            if (!alive) void hh.dispose();
            else host.value = hh;
          },
          (e) => alive && (error.value = e),
        );
    }
    onBeforeUnmount(() => {
      alive = false;
      if (created) void created.dispose();
    });
    return () => {
      if (error.value !== undefined) return slots.error?.({ error: error.value }) ?? null;
      if (!host.value) return slots.fallback?.() ?? null;
      return h(ProvideHost, { host: host.value }, () => slots.default?.());
    };
  },
});

/** Provides the host to its slot (provide() runs in setup, once the host exists). */
const ProvideHost = defineComponent({
  name: "GraftHostProvide",
  props: { host: { type: Object as PropType<GraftHost>, required: true } },
  setup(props, { slots }) {
    provide(GRAFT_HOST, props.host);
    return () => slots.default?.();
  },
});

/** The state of an instance, as a ref that follows it. */
export function useInstanceState(instance: Ref<AppInstance | null | undefined> | AppInstance | null | undefined): Ref<InstanceState | undefined> {
  const source = instance && "value" in (instance as object) ? (instance as Ref<AppInstance | null | undefined>) : shallowRef(instance as AppInstance | null | undefined);
  const state = ref<InstanceState | undefined>(source.value?.state);
  let off: (() => void) | undefined;
  const follow = (inst: AppInstance | null | undefined) => {
    off?.();
    off = undefined;
    state.value = inst?.state;
    if (inst) off = inst.on("state", (s) => (state.value = s));
  };
  watch(source, follow, { immediate: true });
  onBeforeUnmount(() => off?.());
  return state;
}

/** An instance by id, or the first of an app; follows instances being created and ended. */
export function useInstance(appIdOrInstanceId: string): { instance: ShallowRef<AppInstance | undefined>; state: Ref<InstanceState | undefined> } {
  const host = useGraftHost();
  const find = () => {
    const byId = host.instances.get(appIdOrInstanceId);
    if (byId) return byId;
    for (const i of host.instances.values()) if (i.appId === appIdOrInstanceId) return i;
    return undefined;
  };
  const instance = shallowRef<AppInstance | undefined>(find());
  const off = host.onLifecycle("instance", () => (instance.value = find()));
  onBeforeUnmount(off);
  return { instance, state: useInstanceState(instance) };
}

/** Expose a host method while the component is mounted. */
export function useHostMethod(name: string, fn: (...args: any[]) => unknown, opts?: ExposeOptions): void {
  const host = useGraftHost();
  onBeforeUnmount(host.expose(name, (...args: unknown[]) => fn(...args), opts));
}

/** Subscribe to an event (from apps or the host) while the component is mounted. */
export function useHostEvent(name: string, fn: (payload: any, ev: EventContext) => unknown, opts?: SubscribeOptions): void {
  const host = useGraftHost();
  const sub = host.on(name, (p, ev) => fn(p, ev), opts);
  onBeforeUnmount(() => sub());
}

/** What tells two bind options apart, besides the adapter: the options as JSON. */
const bindKey = (b: BindOptions | undefined) => (b ? JSON.stringify(b, (k, v) => (k === "adapter" || typeof v === "function" ? undefined : v)) : "");

/** MountOptions.frame from the props: title, and the frame's class and style (camelCase names become kebab-case). */
function frameOf(p: { title?: string | undefined; frame?: { className?: string; style?: Record<string, string> } | undefined }): FrameAttributes {
  const out: FrameAttributes = {};
  if (p.title !== undefined) out.title = p.title;
  if (p.frame?.className) out.className = p.frame.className;
  if (p.frame?.style) {
    out.style = Object.fromEntries(Object.entries(p.frame.style).map(([k, v]) => [k.startsWith("--") ? k : k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()), v]));
  }
  return out;
}

/** Instances whose component unmounted; ended after a tick unless a remount takes them back. */
const parting = new Map<AppInstance, ReturnType<typeof setTimeout>>();

/**
 * An app instance in a container that fills this element (the counterpart of React's <GraftApp>).
 * Props: appId, params (a change goes to the app), route (controlled), bind (a host path or query parameter the
 * app's routes are bound to, while mounted; not with route), history ("isolated"), keepAlive, instanceId,
 * version, autoRestart, title, frame ({ className, style } of the iframe itself; a change applies to the current
 * frame and to later ones), autoHeight (true or { min, max }: the frame follows the app's height; read at mount).
 * Events: ready, state-change, route-change, app-error.
 * Slots: fallback (until ready), error({ error, retry }).
 */
export const GraftApp = defineComponent({
  name: "GraftApp",
  props: {
    appId: { type: String, required: true },
    params: { type: Object as PropType<Record<string, JsonValue>>, default: undefined },
    route: { type: String, default: undefined },
    bind: { type: Object as PropType<BindOptions>, default: undefined },
    history: { type: String as PropType<"isolated">, default: undefined },
    keepAlive: { type: Boolean, default: false },
    instanceId: { type: String, default: undefined },
    version: { type: String, default: undefined },
    autoRestart: { type: Number, default: 0 },
    title: { type: String, default: undefined },
    frame: { type: Object as PropType<{ className?: string; style?: Record<string, string> }>, default: undefined },
    autoHeight: { type: [Boolean, Object] as PropType<boolean | AutoHeight>, default: undefined },
  },
  emits: {
    ready: (_i: AppInstance) => true,
    "state-change": (_s: InstanceState, _i: AppInstance) => true,
    "route-change": (_r: string) => true,
    "app-error": (_e: { message: string; stack?: string }, _i: AppInstance) => true,
  },
  slots: Object as SlotsType<{ fallback?: () => VNode[]; error?: (p: { error: unknown; retry: () => void }) => VNode[] }>,
  setup(props, { emit, slots }) {
    const host = useGraftHost();
    const container = ref<HTMLElement | null>(null);
    const instance = shallowRef<AppInstance | null>(null);
    const failure = shallowRef<unknown>(undefined);
    const state = useInstanceState(instance);
    let restarts = 0;
    let offs: (() => void)[] = [];
    // Binding changes run in order: a release waits for a bind still loading.
    let binding: Promise<unknown> = Promise.resolve();

    const start = () => {
      const el = container.value;
      if (!el) return;
      if (props.bind && props.route !== undefined) throw new TypeError("<GraftApp>: a bound app's route comes from the host URL; give bind or route, not both");
      if (props.bind && props.history) throw new TypeError('<GraftApp>: bind and history="isolated" exclude each other');
      const instanceId = props.instanceId ?? (props.keepAlive ? props.appId : undefined);
      const previous = instance.value;
      let inst: AppInstance;
      const t = previous ? parting.get(previous) : undefined;
      if (previous && t !== undefined && previous.appId === props.appId && previous.state !== "terminated") {
        clearTimeout(t);
        parting.delete(previous);
        inst = previous;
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
        restarts = 0;
      }
      instance.value = inst;
      failure.value = undefined;
      offs = [
        inst.on("state", (s) => {
          emit("state-change", s, inst);
          if (s === "ready") {
            failure.value = undefined;
            emit("ready", inst);
          }
          if (s === "crashed") {
            inst.ready.catch((e: unknown) => {
              if (restarts < props.autoRestart) {
                restarts++;
                void inst.resume();
              } else failure.value = e ?? new Error("the app crashed");
            });
          }
        }),
        inst.on("navigate", (r) => emit("route-change", r)),
        inst.on("error", (e) => emit("app-error", e, inst)),
      ];
    };
    const stop = () => {
      offs.forEach((off) => off());
      offs = [];
      const inst = instance.value;
      if (!inst) return;
      const keepAlive = props.keepAlive;
      parting.set(
        inst,
        setTimeout(() => {
          parting.delete(inst);
          // A binding follows the component: it ends with it (after a bind still loading), the host URL left as it is.
          const end = () => {
            inst.binding?.release();
            void (keepAlive ? inst.hibernate() : inst.terminate("unmounted"));
          };
          void binding.then(end, end);
        }, 0),
      );
    };

    onMounted(start);
    onBeforeUnmount(stop);
    // A different app or instance id is a different instance.
    watch(
      () => [props.appId, props.instanceId] as const,
      () => {
        stop();
        instance.value = null;
        start();
      },
    );
    watch(
      () => (props.params === undefined ? undefined : JSON.stringify(props.params)),
      () => {
        if (instance.value && props.params) instance.value.setParams(props.params);
      },
    );
    watch(
      () => JSON.stringify(frameOf(props)),
      (key) => {
        const inst = instance.value;
        if (inst && JSON.stringify(inst.frameAttributes) !== key) inst.setFrameAttributes(frameOf(props));
      },
    );
    watch(
      () => props.route,
      (r) => {
        const inst = instance.value;
        if (inst && r !== undefined && r !== inst.route) void inst.navigate(r);
      },
    );
    // Bind options that changed while mounted: bind again (or release). The mount bound the first ones.
    watch(
      [() => bindKey(props.bind), () => props.bind?.adapter],
      () => {
        const inst = instance.value;
        if (!inst) return;
        const bind = props.bind;
        binding = binding
          .then<unknown>(() => (bind ? host.bindings.bind(inst, bind) : inst.binding?.release()))
          .catch((e: unknown) => emit("app-error", { message: String((e as Error)?.message ?? e) }, inst));
      },
    );
    const retry = () => {
      failure.value = undefined;
      restarts = 0;
      void instance.value?.resume();
    };
    const overlay = { position: "absolute", inset: "0" };
    return () =>
      // The root takes the component's class and style as they are (absolute, fixed, grid placement, …): the
      // fallbacks are placed against a box of their own inside it.
      h("div", { "data-graft-app": props.appId, "data-state": state.value }, [
        h("div", { style: { position: "relative", width: "100%", height: "100%" } }, [
          h("div", { ref: container, style: { width: "100%", height: "100%" } }),
          failure.value !== undefined && slots.error
            ? h("div", { style: overlay }, slots.error({ error: failure.value, retry }))
            : state.value !== "ready" && slots.fallback
              ? h("div", { style: overlay }, slots.fallback())
              : null,
        ]),
      ]);
  },
});

export { useHostHistoryAdapter } from "./bind.js";
export type { VueRouterLike } from "./bind.js";
