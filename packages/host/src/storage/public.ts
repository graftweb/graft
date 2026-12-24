/**
 * Storage backends (docs/design/03 §3.3–§3.4), as @graftweb/host/storage: a subpath so that a host that
 * only passes a backend spec ("auto", "web-object", "idb", "memory") does not bundle the engine up front.
 * The types stay exported from @graftweb/host too.
 */
export { detectBackend, idbBackend, idbTreeBackend, memoryBackend, webObjectBackend } from "./backends.js";
export { TreeBackend } from "./tree.js";
export type { TreeBackendOptions } from "./tree.js";
export type { ContentRef, DomainRow, JournalRow, MetaDb, MetaTxn, NodeRow, ObjectRow } from "./meta.js";
export type { HeldLock, LockManagerLike, LockOptions } from "./locks.js";
export type {
  BackendFile,
  BackendInfo,
  BaseChange,
  DomainAcl,
  DomainInfo,
  DomainStore,
  Mutation,
  NodeLockHook,
  StorageBackend,
  Upload,
} from "./backend.js";
export type { BackendSpec, IdbBackendOptions, IdbTreeBackendOptions, MemoryBackendOptions } from "./backends.js";
export type { ContentBackend, ContentWriter, RandomFile } from "./content.js";
