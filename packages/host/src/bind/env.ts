import type { Unsubscribe } from "../deps.js";

/** sessionStorage, or what stands in for it. */
export interface SessionLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** What bindings need of the host page; browserBindEnv() is the real one, tests pass fakes. */
export interface BindEnv {
  /** Origin of the host page: the seed's host. */
  origin: string;
  now(): number;
  /** Length of the joint session history (history.length). */
  historyLength(): number;
  /** window.history.go, for adapters without go. */
  go(delta: number): void;
  /** The host page's sessionStorage; null when it is blocked. */
  session: SessionLike | null;
  /** Trusted user input on the host page (pointerdown, keydown, touchstart, click). */
  onUserInput(fn: () => void): Unsubscribe;
  setTitle(title: string): void;
}

const INPUT = ["pointerdown", "keydown", "touchstart", "click"] as const;

export function browserBindEnv(win: Window = window): BindEnv {
  let session: SessionLike | null = null;
  try {
    session = win.sessionStorage;
  } catch {
    // blocked: state over the inline limit is dropped
  }
  return {
    origin: win.location.origin,
    now: () => win.performance.now(),
    historyLength: () => win.history.length,
    go: (d) => win.history.go(d),
    session,
    onUserInput(fn) {
      const on = (e: Event) => {
        if (e.isTrusted) fn();
      };
      for (const t of INPUT) win.addEventListener(t, on, { capture: true, passive: true });
      return () => {
        for (const t of INPUT) win.removeEventListener(t, on, { capture: true });
      };
    },
    setTitle(title) {
      win.document.title = title;
    },
  };
}
