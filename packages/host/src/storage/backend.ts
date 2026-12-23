import type {
  Access,
  BackendCaps,
  BatchOp,
  ChangeRecord,
  DomainId,
  ListResult,
  NodeInfo,
  WriteOptions,
} from "@graftweb/protocol";

/**
 * Access control list of a domain (docs/design/03 §3.3.2). Entries are app ids or prefix
 * patterns ("com.acme.*"); a pattern never matches a derived app id ("<appId>--draft-<n>").
 */
export interface DomainAcl {
  owner: string | "host";
  readers: string[];
  writers: string[];
}

export interface DomainInfo {
  id: DomainId;
  created: number;
  usage: number;
  quota: number | null;
  acl: DomainAcl | null;
}

/** A change as a backend reports it; the engine adds seq, domain and source. */
export type BaseChange = Omit<ChangeRecord, "seq" | "domain" | "by">;

export interface Mutation<T = NodeInfo> {
  value: T;
  changes: BaseChange[];
  /** Journal sequence number of the commit, when the backend keeps a journal. */
  seq?: number;
}

/**
 * Hook a backend calls once it knows which node a random-access handle opens, before it
 * touches it: the engine takes the node's cross-tab lock there (docs/design/03 §3.7.2).
 */
export type NodeLockHook = (nodeKey: string) => Promise<void>;

export interface BackendFile {
  readonly mode: Access;
  /** Stable identity of the node, for locks. */
  readonly key: string;
  size(): Promise<number>;
  read(offset: number, length: number): Promise<Uint8Array>;
  write(offset: number, data: Uint8Array): Promise<number>;
  truncate(size: number): Promise<void>;
  /** Makes what was written durable; an rw handle's flush also commits the node's size (as fsync). */
  flush(): Promise<Mutation | void>;
  /** Commits size, mtime and etag of an rw handle; returns the node as it is now. */
  close(): Promise<Mutation>;
}

export interface Upload {
  write(chunk: Uint8Array): Promise<void>;
  readonly written: number;
  commit(): Promise<Mutation>;
  abort(): Promise<void>;
}

export interface DomainStore {
  readonly id: DomainId;
  info(): Promise<DomainInfo>;
  setAcl(acl: DomainAcl | null): Promise<void>;
  setQuota(bytes: number | null): Promise<void>;

  stat(path: string): Promise<NodeInfo>;
  list(path: string, options?: { cursor?: string; limit?: number }): Promise<ListResult>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<Mutation>;
  remove(path: string, options?: { recursive?: boolean }): Promise<Mutation<void>>;
  move(from: string, to: string, options?: { overwrite?: boolean }): Promise<Mutation>;
  copy(from: string, to: string, options?: { overwrite?: boolean }): Promise<Mutation>;
  read(path: string, offset?: number, length?: number): Promise<{ data: Uint8Array; info: NodeInfo }>;
  blob(path: string): Promise<Blob>;
  write(path: string, data: Uint8Array | Blob, options?: WriteOptions): Promise<Mutation>;
  upload(path: string, options?: WriteOptions): Promise<Upload>;
  open(path: string, mode: Access, options?: { create?: boolean; lock?: NodeLockHook }): Promise<BackendFile>;
  setMeta(path: string, meta: Record<string, string> | null, type?: string | null): Promise<Mutation>;
  /** Applies every op or none; the value has one entry per op (null for a delete). */
  batch(ops: BatchOp[]): Promise<Mutation<Array<NodeInfo | null>>>;
}

export interface BackendInfo {
  kind: string;
  caps: BackendCaps;
  /** Set when the backend is a fallback that keeps nothing (memory after a failed probe). */
  degraded?: string;
}

/** A storage backend (docs/design/03 §3.4.1). Tauri and custom backends implement this. */
export interface StorageBackend {
  readonly kind: string;
  readonly caps: BackendCaps;
  openDomain(id: DomainId, options?: { create?: boolean }): Promise<DomainStore>;
  /** Domain info without creating it; null when it does not exist. */
  domainInfo(id: DomainId): Promise<DomainInfo | null>;
  deleteDomain(id: DomainId): Promise<void>;
  listDomains(): Promise<DomainInfo[]>;
  estimate(): Promise<{ usage: number; quota: number; persisted: boolean }>;
  /** Commits after `seq`, for watchers that missed a broadcast (docs/design/03 §3.8). */
  journalSince?(seq: number): Promise<Array<{ seq: number; domain: DomainId; changes: BaseChange[] }> | null>;
  /** Changes made outside Graft (caps.externalChanges). */
  watchExternal?(cb: (domain: DomainId, changes: BaseChange[]) => void): () => void;
  /** Background maintenance: removes objects no node refers to. */
  sweep?(): Promise<void>;
  close?(): Promise<void>;
}
