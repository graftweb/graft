import type { BootPlan, FileEntry } from "@graftweb/protocol";

/** Cache Storage and IndexedDB names of the runtime origin (docs/design/01 §5.2). Bump the format to drop old layouts. */
export const BLOBS_CACHE = "graft-v1-blobs";
export const META_CACHE = "graft-v1-meta";
export const CLIENTS_DB = "graft-v1";

export const blobKey = (h: string) => "/__graft/blob/" + h;
export const packKey = (contentHash: string, n: number) => "/__graft/pack/" + contentHash + "/" + n;
export const CURRENT_KEY = "/__graft/meta/current";
export const pkgKey = (contentHash: string) => "/__graft/meta/pkg/" + contentHash;
/** A package being written: what it will need, so that a collection meanwhile keeps it (PENDING_TTL_MS). */
export const pendingKey = (contentHash: string) => "/__graft/meta/pending/" + contentHash;
export const PENDING_TTL_MS = 120_000;
export interface PendingWrite {
  contentHash: string;
  blobs: string[];
  since: number;
}

/** Files below this size are written into per-version packs, larger ones content-addressed one by one. */
export const PACK_THRESHOLD = 64 * 1024;
export const PACK_LIMIT = 8 * 1024 * 1024;

/** A file as the service worker finds it: in a pack (p, o) or under its own hash. */
export interface RuntimeFile extends FileEntry {
  p?: number;
  o?: number;
}

/** A package as the service worker serves it. */
export interface RuntimeIndex extends Omit<BootPlan, "files"> {
  format: 1;
  files: Record<string, RuntimeFile>;
  packs: number;
}

/** The cache keys a runtime index needs. */
export function keysOf(idx: RuntimeIndex): string[] {
  const out = new Set<string>();
  for (const f of Object.values(idx.files)) out.add(f.p !== undefined ? packKey(idx.contentHash, f.p) : blobKey(f.h));
  return [...out];
}

/** Messages from a page of the origin to its service worker; answered on the transferred port. */
export type SwRequest = { type: "current"; contentHash: string } | { type: "gc" } | { type: "purge" } | { type: "state" };
