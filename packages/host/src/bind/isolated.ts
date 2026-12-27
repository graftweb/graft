import { HISTORY_VERSION, encodeFrameName, isHistoryAppMessage, type HistorySeed } from "@graftweb/protocol";
import type { BindEnv } from "./env.js";
import type { BoundInstance } from "./binding.js";
import { canonicalRoute } from "./url.js";

/**
 * history: "isolated" (docs/design/07 §4.3): the shim keeps the app's history to itself, a virtual stack in the
 * frame, and makes no entries. The host only follows the app's route; it writes no URL.
 */
export class IsolatedHistory {
  #inst: BoundInstance;
  #env: BindEnv;
  #route: () => string;

  /** route: the instance's current route. */
  constructor(inst: BoundInstance, env: BindEnv, route: () => string) {
    this.#inst = inst;
    this.#env = env;
    this.#route = route;
  }

  frameName(): string {
    const seed: HistorySeed = { v: HISTORY_VERSION, route: this.#route(), i: 0, length: 1, host: this.#env.origin, mode: "isolated" };
    return encodeFrameName(this.#inst.appId, seed) ?? encodeFrameName(this.#inst.appId)!;
  }

  receive(data: unknown): void {
    if (!isHistoryAppMessage(data) || data.t === "go") return;
    const route = canonicalRoute(data.route);
    if (route === null || route === this.#route()) return;
    this.#inst.routed(route, { kind: data.t === "push" ? "push" : "replace", hostUrl: null });
    this.#inst.setFrameName(this.frameName());
  }
}
