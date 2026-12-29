/**
 * <graft-app app-id="…">: an app instance as a custom element, for pages without a framework
 * (docs/design/04 §SDK.6.3). defineGraftElement(host) registers it for one host.
 */
import type { GraftHost } from "./host.js";
import type { AppInstance, FrameAttributes, InstanceState } from "./instance.js";
import type { JsonValue } from "./deps.js";
import type { MountOptions } from "./host.js";
import type { BindOptions, HostHistoryAdapter } from "./bind/types.js";

const BIND_ATTRS = [
  "bind-path",
  "bind-param",
  "bind-scope",
  "bind-search",
  "bind-hash",
  "bind-host-params",
  "bind-param-prefix",
  "bind-trailing-slash",
  "bind-fallback",
  "bind-host-navigation",
  "bind-allow-leave",
  "bind-title",
];

/** The bind options an element's attributes give (bind-path or bind-param, and the rest); undefined without either. */
export function bindFromAttributes(el: Element, adapter?: HostHistoryAdapter): BindOptions | undefined {
  const path = el.getAttribute("bind-path");
  const param = el.getAttribute("bind-param");
  if (path === null && param === null) return undefined;
  const o: Record<string, unknown> = path !== null ? { path } : { param };
  const text = (attr: string, key: string) => {
    const v = el.getAttribute(attr);
    if (v !== null) o[key] = v;
  };
  text("bind-scope", "scope");
  text("bind-hash", "hash");
  text("bind-fallback", "fallback");
  text("bind-host-navigation", "hostNavigation");
  if (path !== null) {
    text("bind-search", "search");
    text("bind-param-prefix", "paramPrefix");
    text("bind-trailing-slash", "trailingSlash");
    const hp = el.getAttribute("bind-host-params");
    if (hp !== null) o.hostParams = hp.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (el.hasAttribute("bind-allow-leave")) o.allowLeave = true;
  if (el.hasAttribute("bind-title")) o.title = true;
  if (adapter) o.adapter = adapter;
  return o as unknown as BindOptions;
}

export interface GraftAppElementEvents {
  /** detail: { state, prev } */
  "graft-state": CustomEvent<{ state: InstanceState; prev: InstanceState }>;
  /** detail: { route } */
  "graft-navigate": CustomEvent<{ route: string }>;
  /** detail: the app's runtime error */
  "graft-error": CustomEvent<{ message: string; stack?: string }>;
}

/**
 * Register the element. Attributes: app-id (required), instance-id, route, version, keep-alive,
 * params (JSON); route binding (docs/design/07): bind-path or bind-param, with bind-host-params (comma separated),
 * bind-param-prefix, bind-search, bind-hash, bind-scope, bind-trailing-slash, bind-fallback, bind-host-navigation, bind-allow-leave,
 * bind-title (route is ignored while bound), and history="isolated"; the iframe's title, frame-class and frame-style
 * (CSS declarations; the frame is in the element's shadow root, so a class needs styles adopted there); auto-height sizes
 * the frame to the app's height, within auto-height-min and auto-height-max (read at mount). element.adapter sets the host history adapter (default historyAdapter()).
 * Removing the element ends the instance (keep-alive: hibernates it) and its binding; moving it keeps both.
 * element.instance is the AppInstance.
 */
export function defineGraftElement(host: GraftHost, name = "graft-app"): CustomElementConstructor {
  const existing = customElements.get(name);
  if (existing) return existing;

  class GraftAppElement extends HTMLElement {
    static observedAttributes = ["app-id", "instance-id", "route", "params", "title", "frame-class", "frame-style", ...BIND_ATTRS];
    #instance: AppInstance | null = null;
    #adapter: HostHistoryAdapter | undefined;
    // Binding changes run in order (a release waits for a bind still loading); #pending counts those not done.
    #binding: Promise<unknown> = Promise.resolve();
    #pending = 0;
    #offs: Array<() => void> = [];
    #parting: ReturnType<typeof setTimeout> | undefined;
    #box: HTMLDivElement | null = null;

    get instance(): AppInstance | null {
      return this.#instance;
    }

    /** The host history adapter of the binding; setting it binds again. */
    get adapter(): HostHistoryAdapter | undefined {
      return this.#adapter;
    }
    set adapter(a: HostHistoryAdapter | undefined) {
      if (a === this.#adapter) return;
      this.#adapter = a;
      if (this.#instance && this.isConnected) this.#rebind();
    }

    #rebind(): void {
      const inst = this.#instance;
      if (!inst) return;
      const bind = bindFromAttributes(this, this.#adapter);
      this.#pending++;
      this.#binding = this.#binding
        .then<unknown>(() => (bind ? host.bindings.bind(inst, bind) : inst.binding?.release()))
        .catch((e: unknown) => this.dispatchEvent(new CustomEvent("graft-error", { detail: { message: String((e as Error)?.message ?? e) } })))
        .finally(() => this.#pending--);
    }

    connectedCallback(): void {
      if (!this.style.display) this.style.display = "block";
      if (!this.#box) {
        this.#box = document.createElement("div");
        this.#box.style.cssText = "width:100%;height:100%";
        (this.shadowRoot ?? this.attachShadow({ mode: "open" })).appendChild(this.#box);
      }
      if (this.#parting !== undefined) {
        // Moved in the document: the same instance continues.
        clearTimeout(this.#parting);
        this.#parting = undefined;
        if (this.#instance && this.#instance.container !== this.#box) void this.#instance.moveTo(this.#box);
        return;
      }
      this.#mount();
    }

    disconnectedCallback(): void {
      const inst = this.#instance;
      if (!inst) return;
      this.#parting = setTimeout(() => {
        this.#parting = undefined;
        this.#unmount(this.hasAttribute("keep-alive"));
      }, 0);
    }

    attributeChangedCallback(attr: string, old: string | null, value: string | null): void {
      if (old === value || !this.#instance || !this.isConnected) return;
      if (attr === "route" && value !== null && value !== this.#instance.route) void this.#instance.navigate(value);
      else if (attr === "params") this.#instance.setParams(this.#params());
      else if (attr.startsWith("bind-")) this.#rebind();
      else if (attr === "title" || attr.startsWith("frame-")) this.#instance.setFrameAttributes(this.#frame());
      else if (attr === "app-id" || attr === "instance-id") {
        this.#unmount(false);
        this.#mount();
      }
    }

    #params(): Record<string, JsonValue> {
      const raw = this.getAttribute("params");
      if (!raw) return {};
      try {
        const v = JSON.parse(raw) as unknown;
        return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, JsonValue>) : {};
      } catch {
        return {};
      }
    }

    /** MountOptions.frame: title (default the app id), frame-class, frame-style (CSS declarations). */
    #frame(): FrameAttributes {
      const out: FrameAttributes = { title: this.getAttribute("title") ?? this.getAttribute("app-id") ?? "" };
      const cls = this.getAttribute("frame-class");
      if (cls) out.className = cls;
      const css = this.getAttribute("frame-style");
      if (css) {
        const decl = document.createElement("div").style;
        decl.cssText = css;
        out.style = {};
        for (let i = 0; i < decl.length; i++) out.style[decl[i]!] = decl.getPropertyValue(decl[i]!);
      }
      return out;
    }

    #mount(): void {
      const appId = this.getAttribute("app-id");
      if (!appId || !this.#box) return;
      const opts: MountOptions = { params: this.#params(), frame: this.#frame() };
      const id = this.getAttribute("instance-id") ?? (this.hasAttribute("keep-alive") ? appId : null);
      if (id) opts.instanceId = id;
      const bind = bindFromAttributes(this, this.#adapter);
      if (bind) opts.bind = bind;
      else if (this.getAttribute("history") === "isolated") opts.history = "isolated";
      const route = this.getAttribute("route");
      // A bound app's route comes from the host URL.
      if (route && !bind) opts.route = route;
      const version = this.getAttribute("version");
      if (version) opts.version = version;
      if (this.hasAttribute("keep-alive")) opts.keepAlive = true;
      if (this.hasAttribute("auto-height")) {
        const n = (a: string) => (this.hasAttribute(a) ? Number(this.getAttribute(a)) : undefined);
        const min = n("auto-height-min");
        const max = n("auto-height-max");
        opts.autoHeight = { ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) };
      }
      let inst: AppInstance;
      try {
        inst = host.mount(appId, this.#box, opts);
      } catch (e) {
        // A binding that cannot be made (E_EXISTS, an app that is not bindable): no instance.
        this.dispatchEvent(new CustomEvent("graft-error", { detail: { message: String((e as Error)?.message ?? e) } }));
        return;
      }
      this.#instance = inst;
      const fire = (type: string, detail: unknown) => this.dispatchEvent(new CustomEvent(type, { detail }));
      this.#offs = [
        inst.on("state", (state, prev) => {
          this.setAttribute("state", state);
          fire("graft-state", { state, prev });
        }),
        inst.on("navigate", (r) => fire("graft-navigate", { route: r })),
        inst.on("error", (e) => fire("graft-error", e)),
      ];
    }

    #unmount(keepAlive: boolean): void {
      const inst = this.#instance;
      if (!inst) return;
      this.#offs.forEach((off) => off());
      this.#offs = [];
      this.#instance = null;
      const end = () => {
        inst.binding?.release();
        void (keepAlive ? inst.hibernate() : inst.terminate("element removed"));
      };
      // After a bind still loading.
      if (this.#pending) this.#binding = this.#binding.then(end, end);
      else end();
    }
  }

  customElements.define(name, GraftAppElement);
  return GraftAppElement;
}
