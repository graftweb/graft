/**
 * The history shim's interface to the SDK (docs/design/07 §5.4): globalThis.__graftHistory, defined by the shim the
 * runtime injects into a bindable app's documents, once a binding (or isolated mode) activated it.
 */
import type { GraftHistoryShim } from "@graftweb/protocol/history-shim";

export type { GraftHistoryShim };

/** The active shim of a window, if any. */
export function historyShimOf(w: Window | undefined): GraftHistoryShim | undefined {
  const s = (w as { __graftHistory?: GraftHistoryShim } | undefined)?.__graftHistory;
  return s?.v === 1 ? s : undefined;
}
