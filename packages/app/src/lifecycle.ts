import type { EventContext } from "@graftweb/protocol";
import type { AppEndpoint, JsonValue, Unsubscribe } from "./deps.js";

/** Snapshots handed to the host on suspend must stay small (docs/design/04 §SDK.4.2). */
export const MAX_SNAPSHOT_BYTES = 64 * 1024;

export type SuspendHook = () => void | Promise<void>;
export type ResumeHook = (snapshot?: JsonValue) => void;
/** Return false to keep running the current version for now. */
export type UpdateHook = (e: { version: string }) => void | boolean | Promise<void | boolean>;
/** Where a navigation handed to the hook comes from, and the entry's state when it is a bound app's entry. */
export interface NavigateInfo {
  /** navigate: the host asked (instance.navigate); host: the host navigated a bound app; traverse: back / forward. */
  cause: "navigate" | "host" | "traverse";
  state?: unknown;
}
/** Change the app's route in place (a router adapter); the host reloads the app at the route otherwise. */
export type NavigateHook = (route: string, info: NavigateInfo) => void | Promise<void>;

function add<T>(set: Set<T>, fn: T): Unsubscribe {
  set.add(fn);
  return () => set.delete(fn);
}

/** Handles the host's graft.lifecycle.* events for one document. */
export class Lifecycle {
  #suspend = new Set<SuspendHook>();
  #resume = new Set<ResumeHook>();
  #update = new Set<UpdateHook>();
  #navigate: NavigateHook | undefined;
  #snapshot: JsonValue | undefined;
  #resumed: { snapshot?: JsonValue } | undefined;
  #suspendTimeoutMs: number;
  #warn: (...a: unknown[]) => void;

  constructor(opts: { suspendTimeoutMs?: number; warn?: (...a: unknown[]) => void } = {}) {
    this.#suspendTimeoutMs = opts.suspendTimeoutMs ?? 3_000;
    this.#warn = opts.warn ?? ((...a) => console.warn(...a));
  }

  attach(endpoint: AppEndpoint): Unsubscribe {
    const from = { from: "host" as const };
    const subs = [
      endpoint.on("graft.lifecycle.suspend", () => this.#onSuspend(), from),
      endpoint.on("graft.lifecycle.resume", (p) => this.#onResume(p as { snapshot?: JsonValue } | undefined), from),
      endpoint.on("graft.lifecycle.update", (p, ev) => this.#onUpdate(p as { version: string }, ev), from),
      endpoint.on("graft.lifecycle.navigate", (p) => this.#onNavigate(p as { route: string }), from),
    ];
    return () => subs.forEach((s) => s());
  }

  onSuspend(fn: SuspendHook): Unsubscribe {
    return add(this.#suspend, fn);
  }
  onResume(fn: ResumeHook): Unsubscribe {
    const off = add(this.#resume, fn);
    // Registered after the resume event arrived: still hand over the snapshot.
    if (this.#resumed) {
      const r = this.#resumed;
      queueMicrotask(() => this.#call(() => fn(r.snapshot)));
    }
    return off;
  }
  onUpdate(fn: UpdateHook): Unsubscribe {
    return add(this.#update, fn);
  }
  onNavigate(fn: NavigateHook): Unsubscribe {
    this.#navigate = fn;
    return () => {
      if (this.#navigate === fn) this.#navigate = undefined;
    };
  }

  setSnapshot(data: JsonValue): void {
    let size: number;
    try {
      size = JSON.stringify(data).length;
    } catch {
      throw new TypeError("setSnapshot: the snapshot must be JSON");
    }
    if (size > MAX_SNAPSHOT_BYTES) {
      throw new RangeError("setSnapshot: over 64 KB; keep large state in app.storage");
    }
    this.#snapshot = data;
  }

  async #onSuspend(): Promise<{ snapshot?: JsonValue }> {
    const hooks = [...this.#suspend].map((fn) => Promise.resolve().then(fn).catch((e) => this.#warn("graft: onSuspend failed", e)));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((r) => (timer = setTimeout(r, this.#suspendTimeoutMs)));
    await Promise.race([Promise.all(hooks), limit]);
    clearTimeout(timer);
    return this.#snapshot === undefined ? {} : { snapshot: this.#snapshot };
  }

  #onResume(p: { snapshot?: JsonValue } | undefined): void {
    this.#resumed = p ?? {};
    if (p?.snapshot !== undefined) this.#snapshot = p.snapshot;
    for (const fn of this.#resume) this.#call(() => fn(p?.snapshot));
  }

  async #onUpdate(p: { version: string }, ev: EventContext): Promise<unknown> {
    let keep = false;
    for (const fn of this.#update) {
      try {
        if ((await fn({ version: p.version })) === false) keep = true;
      } catch (e) {
        this.#warn("graft: onUpdate failed", e);
      }
    }
    if (keep && ev.cancelable) return ev.cancel("deferred by the app");
    return undefined;
  }

  async #onNavigate(p: { route: string }): Promise<unknown> {
    const nav = this.#navigate;
    if (!nav || typeof p?.route !== "string") return undefined;
    await nav(p.route, { cause: "navigate" });
    return { route: p.route, handled: true };
  }

  #call(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.#warn("graft: lifecycle hook failed", e);
    }
  }
}
