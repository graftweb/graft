/** Tauri's invoke: a command of the graft plugin, with JSON arguments or raw bytes and headers. */
export type Invoke = <T = unknown>(cmd: string, args?: Record<string, unknown> | Uint8Array, options?: { headers?: Record<string, string> }) => Promise<T>;

/** The page's Tauri invoke (window.__TAURI_INTERNALS__), unless one is given. */
export function tauriInvoke(given?: Invoke): Invoke {
  if (given) return given;
  const internals = (globalThis as { __TAURI_INTERNALS__?: { invoke: Invoke } }).__TAURI_INTERNALS__;
  if (!internals) throw new Error("@graftweb/host-tauri runs in a Tauri webview (no __TAURI_INTERNALS__ here)");
  return (cmd, args, options) => internals.invoke(cmd, args, options);
}

/** The plugin's commands are "plugin:graft|<name>". */
export const cmd = (name: string) => "plugin:graft|" + name;

/** Errors of the plugin arrive as { code, message }; storage codes become storage errors upstream. */
export function asError(e: unknown): Error {
  if (e instanceof Error) return e;
  const o = e as { code?: string; message?: string } | string;
  if (typeof o === "string") return new Error(o);
  return Object.assign(new Error(o?.message ?? "Tauri command failed"), { code: o?.code ?? "E_STORAGE_IO" });
}
