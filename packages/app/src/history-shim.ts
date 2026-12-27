/**
 * The history shim's interface to the SDK (docs/design/07 §5.4): globalThis.__graftHistory, defined by the shim the
 * runtime injects into a bindable app's documents, once a binding (or isolated mode) activated it.
 */

export interface GraftHistoryPop {
  /** The app route of the entry that became current. */
  route: string;
  /** The app's history state of that entry. */
  state: unknown;
  /** traverse: back / forward; host: the host navigated (instance.navigate, a host link). */
  cause: "traverse" | "host";
}

export interface GraftHistoryShim {
  readonly v: 1;
  readonly mode: "host" | "isolated";
  readonly bound: boolean;
  readonly index: number;
  readonly length: number;
  onPop(fn: (e: GraftHistoryPop) => void | Promise<void>, opts?: { traverse?: boolean }): () => void;
  onChange(fn: () => void): () => void;
}

/** The active shim of a window, if any. */
export function historyShimOf(w: Window | undefined): GraftHistoryShim | undefined {
  const s = (w as { __graftHistory?: GraftHistoryShim } | undefined)?.__graftHistory;
  return s?.v === 1 ? s : undefined;
}
