import { toWireError } from "@graftweb/protocol";
import { detectBackend } from "./backends.js";
import { FsEngine, type BroadcastLike } from "./engine.js";
import { localEngine, type EngineHandle } from "./handle.js";
import { defaultLocks } from "./locks.js";
import { CALLS, type FromWorker, type ToWorker, type WorkerScope } from "./worker.js";

/**
 * The storage worker's side (docs/design/03 §3.2): OPFS sync access handles exist only in
 * dedicated workers, and the worker keeps storage work off the host's main thread.
 * Run it in a module worker: `serveStorageWorker(self)` (the "@graftweb/host/storage-worker" entry does).
 */
export function serveStorageWorker(scope: WorkerScope): void {
  let engine: EngineHandle | null = null;
  scope.onmessage = async (ev) => {
    const msg = ev.data as ToWorker;
    if (msg.t === "init") {
      try {
        const o = msg.graceMs === undefined ? {} : { graceMs: msg.graceMs };
        const { backend, info } = await detectBackend(msg.backend, o);
        const broadcast = backend.caps.crossContext && typeof BroadcastChannel !== "undefined" ? (new BroadcastChannel("graft:fs") as unknown as BroadcastLike) : null;
        const eo: ConstructorParameters<typeof FsEngine>[0] = { backend, locks: defaultLocks(), broadcast };
        if (msg.coalesceMs !== undefined) eo.coalesceMs = msg.coalesceMs;
        const fs = new FsEngine(eo);
        engine = localEngine(fs, info);
        engine.onChanges((records) => scope.postMessage({ t: "changes", records } satisfies FromWorker));
        void engine.sweep().catch(() => undefined);
        scope.postMessage({ t: "ready", info } satisfies FromWorker);
      } catch (e) {
        scope.postMessage({ t: "fail", error: toWireError(e) } satisfies FromWorker);
      }
      return;
    }
    if (!engine) return;
    if (msg.t === "attach") {
      engine.attach(msg.port, msg.spec);
      return;
    }
    if (msg.t === "call") {
      if (!CALLS.has(msg.m)) {
        scope.postMessage({ t: "ret", id: msg.id, ok: false, e: toWireError(new Error(`unknown call ${msg.m}`)) } satisfies FromWorker);
        return;
      }
      try {
        const v = await (engine[msg.m] as (...a: unknown[]) => unknown)(...msg.a);
        scope.postMessage({ t: "ret", id: msg.id, ok: true, v } satisfies FromWorker);
      } catch (e) {
        scope.postMessage({ t: "ret", id: msg.id, ok: false, e: toWireError(e) } satisfies FromWorker);
      }
    }
  };
}

