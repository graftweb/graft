import { fromWireError, type ChangeRecord } from "@graftweb/protocol";
import type { BackendInfo } from "./backend.js";
import type { BackendSpec } from "./backends.js";
import type { EngineHandle } from "./handle.js";

/** Messages between the control plane and the storage worker. */
export type ToWorker =
  | { t: "init"; backend: BackendSpec; coalesceMs?: number; graceMs?: number }
  | { t: "call"; id: number; m: keyof EngineHandle; a: unknown[] }
  | { t: "attach"; port: MessagePort; spec: Parameters<EngineHandle["attach"]>[1] };

export type FromWorker =
  | { t: "ready"; info: BackendInfo }
  | { t: "fail"; error: unknown }
  | { t: "ret"; id: number; ok: true; v?: unknown }
  | { t: "ret"; id: number; ok: false; e: unknown }
  | { t: "changes"; records: ChangeRecord[] };

export interface WorkerScope {
  postMessage(m: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent) => void) | null;
}

export const CALLS = new Set(["update", "detach", "addLease", "removeLease", "domainInfo", "ensureDomain", "setAcl", "setQuota", "deleteDomain", "listDomains", "estimate", "sweep", "close"]);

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
