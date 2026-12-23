import { fromWireError, toWireError, type ChangeRecord } from "@graftweb/protocol";
import type { BackendInfo } from "./backend.js";
import { detectBackend, type BackendSpec } from "./backends.js";
import { FsEngine, type BroadcastLike } from "./engine.js";
import { localEngine, type EngineHandle } from "./handle.js";
import { defaultLocks } from "./locks.js";

/** Messages between the control plane and the storage worker. */
type ToWorker =
  | { t: "init"; backend: BackendSpec; coalesceMs?: number; graceMs?: number }
  | { t: "call"; id: number; m: keyof EngineHandle; a: unknown[] }
  | { t: "attach"; port: MessagePort; spec: Parameters<EngineHandle["attach"]>[1] };

type FromWorker =
  | { t: "ready"; info: BackendInfo }
  | { t: "fail"; error: unknown }
  | { t: "ret"; id: number; ok: true; v?: unknown }
  | { t: "ret"; id: number; ok: false; e: unknown }
  | { t: "changes"; records: ChangeRecord[] };

interface WorkerScope {
  postMessage(m: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent) => void) | null;
}

const CALLS = new Set(["update", "detach", "addLease", "removeLease", "domainInfo", "ensureDomain", "setAcl", "setQuota", "deleteDomain", "listDomains", "estimate", "sweep", "close"]);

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

export interface WorkerEngineOptions {
  backend?: BackendSpec;
  coalesceMs?: number;
  graceMs?: number;
  /** How long the worker may take to open its backend. */
  timeoutMs?: number;
}

/** The control plane's handle on an engine in a storage worker. */
export function workerEngine(target: Worker | WorkerScope, o: WorkerEngineOptions = {}): Promise<EngineHandle> {
  const worker = target as WorkerScope & { terminate?: () => void };
  return new Promise((resolve, reject) => {
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
    const listeners = new Set<(r: ChangeRecord[]) => void>();
    let next = 1;
    const timer = setTimeout(() => reject(new Error("the storage worker did not start")), o.timeoutMs ?? 20_000);
    const call = (m: keyof EngineHandle, ...a: unknown[]) =>
      new Promise<unknown>((res, rej) => {
        const id = next++;
        pending.set(id, { resolve: res, reject: rej });
        worker.postMessage({ t: "call", id, m, a } satisfies ToWorker);
      });
    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as FromWorker;
      switch (msg.t) {
        case "ready": {
          clearTimeout(timer);
          const handle: EngineHandle = {
            info: msg.info,
            attach: (port, spec) => worker.postMessage({ t: "attach", port: port as MessagePort, spec } satisfies ToWorker, [port as MessagePort]),
            update: (id, grants) => void call("update", id, grants),
            detach: async (id, reason) => void (await call("detach", id, reason)),
            addLease: (id, lease) => void call("addLease", id, lease),
            removeLease: async (id, lease) => void (await call("removeLease", id, lease)),
            onChanges: (fn) => {
              listeners.add(fn);
              return () => listeners.delete(fn);
            },
            domainInfo: (id) => call("domainInfo", id) as never,
            ensureDomain: (id) => call("ensureDomain", id) as never,
            setAcl: async (id, acl) => void (await call("setAcl", id, acl)),
            setQuota: async (id, b) => void (await call("setQuota", id, b)),
            deleteDomain: async (id) => void (await call("deleteDomain", id)),
            listDomains: () => call("listDomains") as never,
            estimate: () => call("estimate") as never,
            sweep: async () => void (await call("sweep")),
            close: async () => {
              await call("close").catch(() => undefined);
              worker.terminate?.();
            },
          };
          resolve(handle);
          break;
        }
        case "fail":
          clearTimeout(timer);
          reject(fromWireError(msg.error));
          break;
        case "ret": {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          if (!p) break;
          if (msg.ok) p.resolve(msg.v);
          else p.reject(fromWireError(msg.e));
          break;
        }
        case "changes":
          for (const fn of listeners) fn(msg.records);
          break;
      }
    };
    const init: ToWorker = { t: "init", backend: o.backend ?? "auto" };
    if (o.coalesceMs !== undefined) init.coalesceMs = o.coalesceMs;
    if (o.graceMs !== undefined) init.graceMs = o.graceMs;
    worker.postMessage(init);
  });
}
