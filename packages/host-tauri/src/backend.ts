import { idbTreeBackend } from "@graftweb/host/storage";
import type { IdbBackendOptions, StorageBackend } from "@graftweb/host";
import { NativeContent } from "./content.js";
import { asError, cmd, tauriInvoke, type Invoke } from "./invoke.js";

export interface TauriBackendOptions extends IdbBackendOptions {
  invoke?: Invoke;
}

/**
 * Storage for a Graft host in Tauri (docs/design/03 §3.4.1): the tree's metadata in the webview's IndexedDB
 * (database "graft-tauri"), file contents as files under <app data>/graft/objects, outside the webview's storage.
 */
export function tauriBackend(o: TauriBackendOptions = {}): Promise<StorageBackend> {
  const invoke = tauriInvoke(o.invoke);
  return idbTreeBackend({
    ...o,
    name: o.name ?? "graft-tauri",
    kind: "tauri",
    content: new NativeContent(invoke),
    persistent: true,
    estimate: async () => {
      const e = await invoke<{ usage: number; persisted: boolean }>(cmd("estimate")).catch((err) => { throw asError(err); });
      return { usage: e.usage, quota: Number.MAX_SAFE_INTEGER, persisted: e.persisted };
    },
  });
}
