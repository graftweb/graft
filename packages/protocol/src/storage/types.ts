import type { WireError } from "../errors.js";
import type { Source } from "../source.js";
import type { DomainId } from "./path.js";

export type Access = "r" | "rw";
export type NodeKind = "file" | "directory";

/** What a storage node looks like to its users (docs/design/03 §3.4.1). */
export interface NodeInfo {
  name: string;
  /** Normalized path in its domain; "" is the domain's root. */
  path: string;
  kind: NodeKind;
  /** Bytes; 0 for a directory. */
  size: number;
  /** Milliseconds since the epoch. */
  mtime: number;
  ctime: number;
  /** Changes with every committed change of the node's content or metadata. */
  etag: string;
  type?: string;
  meta?: Record<string, string>;
}

export interface WriteOptions {
  /** Commit only if the node's etag is this one (optimistic concurrency): E_STORAGE_CONFLICT otherwise. */
  ifMatch?: string;
  /** "*": commit only if the node does not exist (E_STORAGE_EXISTS otherwise). */
  ifNoneMatch?: "*";
  /** Make missing parent directories. */
  createParents?: boolean;
  type?: string;
  meta?: Record<string, string>;
  /** Expected size of a streamed write, reserved against the domain's quota. */
  sizeHint?: number;
}

/** One operation of an atomic batch (docs/design/03 §3.7.3); all in one domain. */
export type BatchOp =
  | { op: "write"; path: string; data: Uint8Array | Blob; options?: WriteOptions }
  | { op: "delete"; path: string; recursive?: boolean }
  | { op: "mkdir"; path: string; recursive?: boolean }
  | { op: "move"; path: string; to: string; overwrite?: boolean };

/** The origin of a change: the host, an app instance, or the backend itself (files changed outside Graft). */
export type ChangeSource = Source | { kind: "external" };

export interface ChangeRecord {
  seq: number;
  domain: DomainId;
  type: "create" | "modify" | "delete" | "move" | "overflow";
  path: string;
  oldPath?: string;
  kind?: NodeKind;
  etag?: string;
  size?: number;
  by?: ChangeSource;
}

/** The filter of a `graft.fs.change` subscription (docs/design/03 §3.10). */
export interface WatchFilter {
  domain: DomainId;
  path: string;
  recursive?: boolean;
}

export interface StorageEstimate {
  domainUsage: number;
  domainQuota: number | null;
  originUsage: number;
  originQuota: number;
  persisted: boolean;
}

export interface BackendCaps {
  randomAccess: boolean;
  atomicReplace: boolean;
  atomicBatch: boolean;
  blobRead: "native" | "copy";
  crossContext: boolean;
  externalChanges: boolean;
  persistent: boolean;
  maxFileSize?: number;
}

export interface ListResult {
  entries: NodeInfo[];
  /** Pass back to get the next page; absent on the last page. */
  cursor?: string;
}

/**
 * A temporary loan of a file or directory of one app's domain to another app
 * (graft.fs.share, docs/design/03 §3.13 D4). Structured-clone safe: the lending app hands
 * it to the borrower, which opens it with storage.borrow(lease).
 */
export interface Lease {
  id: string;
  domain: DomainId;
  path: string;
  kind: NodeKind;
  access: Access;
  /** The lending app. */
  from: string;
  /** The app it is lent to. */
  to: string;
  /** Milliseconds since the epoch; null: until revoked or the lending session ends. */
  expiresAt: number | null;
}

/** What a lease grants a session: a path (and, for a directory, what is below it). */
export interface LeaseGrant {
  id: string;
  domain: DomainId;
  path: string;
  access: Access;
}

/** Limits of one data-plane session (docs/design/03 §3.11, §3.12). */
export interface SessionLimits {
  maxInFlight: number;
  maxHandles: number;
  maxStreams: number;
  /** Larger whole-file reads and writes go as streams. */
  maxMessageBytes: number;
  chunkBytes: number;
  window: number;
}

export const DEFAULT_LIMITS: SessionLimits = {
  maxInFlight: 64,
  maxHandles: 256,
  maxStreams: 8,
  maxMessageBytes: 256 * 1024,
  chunkBytes: 1024 * 1024,
  window: 4,
};

/** What `graft.fs.connect` returns to an app (the port is transferred with it). */
export interface ConnectResult {
  port: MessagePort;
  /** The app's own domain. */
  app: DomainId;
  /** Domains granted to this instance and their access. */
  grants: Record<string, Access>;
  caps: BackendCaps;
  limits: SessionLimits;
  persistent: boolean;
  /** Leases lent to this app, in force when it connected. */
  leases?: LeaseGrant[];
}

type Req<Op extends string, Body> = { id: number; op: Op } & Body;
type At = { domain: DomainId; path: string };

/** Requests on the data-plane port. A message is one request or an array of them. */
/** @internal The data-plane requests (docs/design/03 §3.11). */
export type FsRequest =
  | Req<"stat", At>
  | Req<"list", At & { cursor?: string; limit?: number }>
  | Req<"mkdir", At & { recursive?: boolean }>
  | Req<"remove", At & { recursive?: boolean }>
  | Req<"move" | "copy", At & { to: At; overwrite?: boolean }>
  | Req<"read", At & { offset?: number; length?: number }>
  | Req<"blob", At>
  | Req<"write", At & { data: Uint8Array | Blob; options?: WriteOptions }>
  | Req<"setMeta", At & { meta: Record<string, string> | null; type?: string | null }>
  | Req<"batch", { domain: DomainId; ops: BatchOp[] }>
  | Req<"estimate", { domain: DomainId }>
  | Req<"open", At & { mode: Access; create?: boolean; ifAvailable?: boolean }>
  | Req<"h.read", { h: number; offset: number; length: number }>
  | Req<"h.write", { h: number; offset: number; data: Uint8Array }>
  | Req<"h.truncate", { h: number; size: number }>
  | Req<"h.flush" | "h.close" | "h.stat", { h: number }>
  | Req<"ws.open", At & { options?: WriteOptions; /** The bytes come as a PortStream on this port (docs/design/02 §8.1). */ port?: MessagePort }>
  | Req<"rs.open", At & { offset?: number; length?: number; port: MessagePort }>
  | Req<"ws.write", { ws: number; data: Uint8Array }>
  | Req<"ws.close" | "ws.abort", { ws: number }>
  | Req<"lock", { domain: DomainId; name: string; mode: "exclusive" | "shared"; ifAvailable?: boolean }>
  | Req<"unlock", { lock: number }>
  | Req<"cancel", { target: number }>;

export type FsOp = FsRequest["op"];

export type FsResponse =
  | { id: number; ok: true; value?: unknown }
  | { id: number; ok: false; error: WireError };

/** Unsolicited messages from the storage worker to a session. */
export type FsNotice =
  | { notice: "revoked"; domain: DomainId }
  | { notice: "lease"; lease: LeaseGrant }
  | { notice: "lease-revoked"; lease: string }
  | { notice: "closed"; reason: string };

export type FsServerMessage = FsResponse | FsNotice | Array<FsResponse | FsNotice>;
