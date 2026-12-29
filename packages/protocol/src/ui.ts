// The host's UI, a standard contract (docs/design/04 §SDK.4.5): what an app's frame cannot draw over the host page.
// Optional: a host implements what it offers (host.expose(graftUi, …)); apps find it in their capabilities.
import { defineContract, method } from "./contract.js";

export interface ToastOptions {
  /** Default "info". */
  kind?: "info" | "success" | "warning" | "error";
  /** How long it shows; the host's default when omitted. */
  durationMs?: number;
}

export interface ConfirmOptions {
  title?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** The action cannot be undone (a delete): the host shows it so. */
  destructive?: boolean;
}

export interface PromptOptions {
  title?: string;
  defaultValue?: string;
  placeholder?: string;
  confirmLabel?: string;
  cancelLabel?: string;
}

/**
 * graft.ui: toast, confirm and prompt drawn by the host, over its whole page, and shortcut, a key combination the app
 * did not handle (forwardShortcuts of @graftweb/app/ui), such as "Mod+K". confirm and prompt wait for the user.
 */
export const graftUi = /* @__PURE__ */ defineContract(
  "graft.ui",
  {
    methods: {
      toast: method<(message: string, opts?: ToastOptions) => void>({ description: "Show a short message over the host page." }),
      confirm: method<(message: string, opts?: ConfirmOptions) => boolean>({ description: "Ask the user to confirm; true when they do.", interactive: true }),
      prompt: method<(message: string, opts?: PromptOptions) => string | null>({ description: "Ask the user for a line of text; null when they cancel.", interactive: true }),
      shortcut: method<(keys: string) => void>({ description: 'A key combination the app did not handle, such as "Mod+K" (Mod: Meta on Apple platforms, Ctrl elsewhere).' }),
    },
  },
  true,
);
