/**
 * <graft-app app-id="…">: an app instance as a custom element, for pages without a framework
 * (docs/design/04 §SDK.6.3). defineGraftElement(host) registers it for one host.
 */
import type { GraftHost } from "./host.js";
import type { AppInstance, InstanceState } from "./instance.js";
import type { JsonValue } from "./deps.js";
import type { MountOptions } from "./host.js";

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
 * params (JSON). Removing the element ends the instance (keep-alive: hibernates it); moving it
 * keeps it. element.instance is the AppInstance.
 */
export function defineGraftElement(host: GraftHost, name = "graft-app"): CustomElementConstructor {
  const existing = customElements.get(name);
  if (existing) return existing;

  class GraftAppElement extends HTMLElement {
    static observedAttributes = ["app-id", "instance-id", "route", "params"];
    #instance: AppInstance | null = null;
    #offs: Array<() => void> = [];
    #parting: ReturnType<typeof setTimeout> | undefined;
    #box: HTMLDivElement | null = null;

    get instance(): AppInstance | null {
      return this.#instance;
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

    #mount(): void {
      const appId = this.getAttribute("app-id");
      if (!appId || !this.#box) return;
      const opts: MountOptions = { params: this.#params(), frame: { title: this.getAttribute("title") ?? appId } };
      const id = this.getAttribute("instance-id") ?? (this.hasAttribute("keep-alive") ? appId : null);
      if (id) opts.instanceId = id;
      const route = this.getAttribute("route");
      if (route) opts.route = route;
      const version = this.getAttribute("version");
      if (version) opts.version = version;
      if (this.hasAttribute("keep-alive")) opts.keepAlive = true;
      const inst = host.mount(appId, this.#box, opts);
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
      void (keepAlive ? inst.hibernate() : inst.terminate("element removed"));
    }
  }

  customElements.define(name, GraftAppElement);
  return GraftAppElement;
}
