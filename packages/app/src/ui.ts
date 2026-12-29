// @graftweb/app/ui: the host's UI (the graft.ui contract, docs/design/04 §SDK.4.5), where the host offers it, and key
// combinations the app leaves to the host. A module of its own: apps that do not use it do not load it.
import { graftUi, type RemoteOf } from "@graftweb/protocol";
import type { GraftApp } from "./app.js";
import type { Unsubscribe } from "./deps.js";

export { graftUi } from "@graftweb/protocol";
export type { ConfirmOptions, PromptOptions, ToastOptions } from "@graftweb/protocol";

type UiApp = Pick<GraftApp, "context" | "remote" | "call">;
export type HostUiMethod = keyof (typeof graftUi)["methods"];

/**
 * The host's toast, confirm, prompt and shortcut. has(name) tells whether the host offers it (its capabilities name
 * the method): without it, draw your own. Calls to what the host does not offer reject with E_NOT_FOUND_METHOD.
 */
export function hostUi(app: UiApp): RemoteOf<typeof graftUi> & { has(name: HostUiMethod): boolean } {
  const r = app.remote("host", graftUi) as RemoteOf<typeof graftUi>;
  return {
    has: (name) => app.context.host.capabilities.includes(graftUi.methods[name].name),
    toast: r.toast,
    confirm: r.confirm,
    prompt: r.prompt,
    shortcut: r.shortcut,
  };
}

const MODS = ["Mod", "Ctrl", "Alt", "Shift", "Meta"] as const;
const ALIASES: Record<string, (typeof MODS)[number]> = { mod: "Mod", ctrl: "Ctrl", control: "Ctrl", alt: "Alt", option: "Alt", shift: "Shift", meta: "Meta", cmd: "Meta", command: "Meta" };

/** "cmd+shift+p" → "Shift+Meta+P": modifiers in a fixed order, a letter key in upper case. */
export function normalizeShortcut(keys: string): string {
  const parts = keys.split("+").map((p) => p.trim());
  const key = parts.pop() ?? "";
  const mods = new Set(parts.map((p) => ALIASES[p.toLowerCase()] ?? p));
  return [...MODS.filter((m) => mods.has(m)), key.length === 1 ? key.toUpperCase() : key].join("+");
}

const apple = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform ?? "");

/** The event's combination, as written literally and with the platform's command key as Mod. */
function combos(e: KeyboardEvent, isApple: boolean): [string, string] {
  // The physical key for letters and digits: with Alt, macOS changes e.key ("˚" for Alt+K).
  const code = /^(Key[A-Z]|Digit[0-9])$/.test(e.code) ? e.code.slice(-1) : e.key.length === 1 ? e.key.toUpperCase() : e.key;
  const has = { Ctrl: e.ctrlKey, Alt: e.altKey, Shift: e.shiftKey, Meta: e.metaKey };
  const literal = MODS.filter((m) => m !== "Mod" && has[m]);
  const cmd = isApple ? "Meta" : "Ctrl";
  const withMod = has[cmd] ? ["Mod", ...literal.filter((m) => m !== cmd)] : literal;
  return [[...literal, code].join("+"), [...withMod, code].join("+")];
}

/**
 * Report the listed key combinations to the host (graft.ui.shortcut) when the app does not handle them: a keydown
 * that no handler of the app's prevented, while the focus is in the app's frame and the host's shortcuts would not
 * fire. "Mod" is Meta on Apple platforms and Ctrl elsewhere; the host gets the combination as listed. Nothing is
 * reported while the host does not offer graft.ui.shortcut. Returns a function that stops it.
 */
export function forwardShortcuts(app: UiApp, keys: string[], target: Pick<Window, "addEventListener" | "removeEventListener"> = window): Unsubscribe {
  const wanted = new Map(keys.map((k) => [normalizeShortcut(k), k]));
  const isApple = apple();
  const onKey = (e: Event) => {
    const k = e as KeyboardEvent;
    if (k.defaultPrevented || k.isComposing || k.repeat) return;
    const [literal, withMod] = combos(k, isApple);
    const listed = wanted.get(withMod) ?? wanted.get(literal);
    if (listed === undefined || !app.context.host.capabilities.includes(graftUi.methods.shortcut.name)) return;
    k.preventDefault();
    app.call("host", graftUi.methods.shortcut.name, listed).catch(() => {});
  };
  // Bubbling, on the window: the app's own handlers come first, and one that handles the keys prevents the default.
  target.addEventListener("keydown", onKey);
  return () => target.removeEventListener("keydown", onKey);
}
