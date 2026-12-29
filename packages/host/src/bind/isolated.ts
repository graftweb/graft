import { HISTORY_VERSION, encodeFrameName, isHistoryAppMessage, type HistorySeed } from "@graftweb/protocol";
import { cloneSizeOver } from "../rpc/size.js";
import { BINDING_LIMITS } from "./binding.js";
import type { BindEnv } from "./env.js";
import type { BindingDiagnostics, BindingLogEntry, BoundInstance } from "./binding.js";
import { canonicalRoute } from "./url.js";

/**
 * history: "isolated" (docs/design/07 §4.3): the shim keeps the app's history to itself, a virtual stack in the
 * frame, and makes no entries. The host only follows the app's route; it writes no URL.
 */
export class IsolatedHistory {
  #inst: BoundInstance;
  #env: BindEnv;
  #route: () => string;
  #active = false;
  #log: BindingLogEntry[] = [];
  #second = 0;
  #inSecond = 0;
  #counts: BindingDiagnostics["counts"] = {};

  /** route: the instance's current route. */
  constructor(inst: BoundInstance, env: BindEnv, route: () => string) {
    this.#inst = inst;
    this.#env = env;
    this.#route = route;
  }

  frameName(): string {
    const seed: HistorySeed = { v: HISTORY_VERSION, route: this.#route(), i: 0, length: 1, host: this.#env.origin, mode: "isolated", titles: true };
    return encodeFrameName(this.#inst.appId, seed) ?? encodeFrameName(this.#inst.appId)!;
  }

  diagnostics(inst: { id: string; appId: string; route: string }): BindingDiagnostics {
    return {
      key: "isolated:" + inst.id,
      mode: "isolated",
      appId: inst.appId,
      instanceId: inst.id,
      route: inst.route,
      hostUrl: "",
      shim: this.#active ? "active" : "waiting",
      seq: 0,
      entries: { back: 0, forward: 0 },
      counts: { ...this.#counts },
      messages: [...this.#log],
    };
  }

  #count(code: keyof BindingDiagnostics["counts"]): void {
    this.#counts[code] = (this.#counts[code] ?? 0) + 1;
  }

  receive(data: unknown): void {
    // The limits of a binding (docs/design/07 §7.5): a flood or an oversized message is dropped.
    const second = Math.floor(this.#env.now() / 1000);
    if (second !== this.#second) {
      this.#second = second;
      this.#inSecond = 0;
    }
    if (++this.#inSecond > BINDING_LIMITS.messagesPerSecond) return this.#count("message-flood");
    if (!isHistoryAppMessage(data) || data.t === "go") return;
    if (cloneSizeOver([data], [], BINDING_LIMITS.messageBytes) !== undefined) return this.#count("too-large");
    this.#active = true;
    if (data.t === "title") return this.#inst.reportTitle(data.title.slice(0, 500));
    this.#log.push({ at: this.#env.now(), dir: "in", t: data.t, route: data.route.slice(0, 200) });
    if (this.#log.length > 100) this.#log.shift();
    const route = canonicalRoute(data.route);
    if (route === null || route === this.#route()) return;
    this.#inst.routed(route, { kind: data.t === "push" ? "push" : "replace", hostUrl: null });
    this.#inst.setFrameName(this.frameName());
  }
}

