import type { Access, ChangeRecord, DomainId, LeaseGrant } from "@graftweb/protocol";
import type { BackendInfo, DomainAcl, DomainInfo } from "./backend.js";
import type { FsEngine, PortLike, SessionSpec } from "./engine.js";

/**
 * What the control plane needs of the engine, whether it runs in this context or in the
 * storage worker (docs/design/03 §3.2).
 */
export interface EngineHandle {
  readonly info: BackendInfo;
  attach(port: MessagePort | PortLike, spec: SessionSpec): void;
  update(sessionId: string, grants: Record<string, Access> | "all"): void;
  detach(sessionId: string, reason?: string): Promise<void>;
  addLease(sessionId: string, lease: LeaseGrant): void;
  removeLease(sessionId: string, leaseId: string): Promise<void>;
  onChanges(fn: (records: ChangeRecord[]) => void): () => void;
  domainInfo(id: DomainId): Promise<DomainInfo | null>;
  /** Opens (creating if needed) a domain and returns its info. */
  ensureDomain(id: DomainId): Promise<DomainInfo>;
  setAcl(id: DomainId, acl: DomainAcl | null): Promise<void>;
  setQuota(id: DomainId, bytes: number | null): Promise<void>;
  deleteDomain(id: DomainId): Promise<void>;
  listDomains(): Promise<DomainInfo[]>;
  estimate(): Promise<{ usage: number; quota: number; persisted: boolean }>;
  sweep(): Promise<void>;
  close(): Promise<void>;
}

export function localEngine(engine: FsEngine, info: BackendInfo): EngineHandle {
  return {
    info,
    attach: (port, spec) => engine.attach(port as PortLike, spec),
    update: (id, grants) => engine.update(id, grants),
    detach: (id, reason) => engine.detach(id, reason),
    addLease: (id, lease) => engine.addLease(id, lease),
    removeLease: (id, lease) => engine.removeLease(id, lease),
    onChanges: (fn) => engine.onChanges(fn),
    domainInfo: (id) => engine.backend.domainInfo(id),
    ensureDomain: async (id) => (await engine.domain(id, true)).info(),
    setAcl: async (id, acl) => (await engine.domain(id, true)).setAcl(acl),
    setQuota: async (id, bytes) => (await engine.domain(id, true)).setQuota(bytes),
    deleteDomain: async (id) => {
      engine.forget(id);
      await engine.backend.deleteDomain(id);
    },
    listDomains: () => engine.backend.listDomains(),
    estimate: () => engine.backend.estimate(),
    sweep: async () => {
      await engine.backend.sweep?.();
    },
    close: () => engine.close(),
  };
}
