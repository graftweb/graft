import type { BackendInfo, StorageBackend } from "./backend.js";
import { detectBackend, type BackendSpec } from "./backends.js";
import { FsEngine, type BroadcastLike } from "./engine.js";
import { localEngine, type EngineHandle } from "./handle.js";
import { defaultLocks, type LockManagerLike } from "./locks.js";

/** The storage engine in this context (docs/design/03 §3.2): the backend given or detected, and the engine over it. */
export async function openLocalEngine(o: { backend?: StorageBackend | BackendSpec; locks?: LockManagerLike; broadcast?: BroadcastLike | null; coalesceMs?: number }): Promise<EngineHandle> {
  let backend: StorageBackend;
  let info: BackendInfo;
  if (o.backend && typeof o.backend === "object") {
    backend = o.backend;
    info = { kind: backend.kind, caps: backend.caps };
  } else {
    const detected = await detectBackend(o.backend ?? "auto", o.locks ? { locks: o.locks } : {});
    backend = detected.backend;
    info = detected.info;
  }
  let broadcast = o.broadcast;
  if (broadcast === undefined) {
    broadcast = backend.caps.crossContext && typeof BroadcastChannel !== "undefined" ? (new BroadcastChannel("graft:fs") as unknown as BroadcastLike) : null;
  }
  const engineOpts: ConstructorParameters<typeof FsEngine>[0] = { backend, locks: o.locks ?? defaultLocks(), broadcast };
  if (o.coalesceMs !== undefined) engineOpts.coalesceMs = o.coalesceMs;
  return localEngine(new FsEngine(engineOpts), info);
}
