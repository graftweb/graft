import { GraftError, isGraftError, type GraftErrorCode } from "../errors.js";

/**
 * POSIX names of the storage error codes (docs/design/03 §3.5.2). Every storage failure is
 * a GraftError with one of these codes; `detail.errno` carries the POSIX name.
 */
export const STORAGE_ERRNO = {
  E_STORAGE_NOT_FOUND: "ENOENT",
  E_STORAGE_EXISTS: "EEXIST",
  E_STORAGE_NOT_DIR: "ENOTDIR",
  E_STORAGE_IS_DIR: "EISDIR",
  E_STORAGE_NOT_EMPTY: "ENOTEMPTY",
  E_STORAGE_INVALID: "EINVAL",
  E_STORAGE_DENIED: "EACCES",
  E_STORAGE_BUSY: "EBUSY",
  E_STORAGE_CONFLICT: "ECONFLICT",
  E_STORAGE_QUOTA: "ENOSPC",
  E_STORAGE_CLOSED: "EBADF",
  E_STORAGE_IO: "EIO",
  E_STORAGE_UNSUPPORTED: "ENOTSUP",
} as const satisfies Partial<Record<GraftErrorCode, string>>;

export type StorageErrorCode = keyof typeof STORAGE_ERRNO;

export interface StorageErrorDetail {
  errno?: string;
  path?: string;
  domain?: string;
  /** E_STORAGE_QUOTA: which limit was hit. */
  reason?: "domain-quota" | "origin-quota";
  /** E_STORAGE_IO: the name of the underlying error (e.g. InvalidStateError). */
  cause?: string;
  [key: string]: unknown;
}

export function storageError(code: GraftErrorCode, message: string, detail: StorageErrorDetail = {}, hint?: string): GraftError {
  const errno = (STORAGE_ERRNO as Record<string, string>)[code];
  const d = errno && detail.errno === undefined ? { errno, ...detail } : detail;
  return new GraftError(code, message, hint === undefined ? { detail: d } : { detail: d, hint });
}

/** Turns anything a backend throws into a GraftError, keeping GraftErrors as they are. */
export function toStorageError(e: unknown, detail?: StorageErrorDetail): GraftError {
  if (e instanceof GraftError) return e;
  const name = (e as { name?: unknown } | null)?.name;
  const message = (e as { message?: unknown } | null)?.message;
  if (name === "QuotaExceededError") {
    return storageError("E_STORAGE_QUOTA", "the browser's storage quota for the host origin is exhausted", { ...detail, reason: "origin-quota" });
  }
  if (name === "NotSupportedError") {
    return storageError("E_STORAGE_UNSUPPORTED", typeof message === "string" ? message : String(e), { ...detail });
  }
  return storageError("E_STORAGE_IO", typeof message === "string" ? message : String(e), {
    ...detail,
    cause: typeof name === "string" ? name : "Error",
  });
}

export function isStorageError(e: unknown, code?: GraftErrorCode): e is GraftError & { detail: StorageErrorDetail } {
  return isGraftError(e) && (code === undefined ? e.code.startsWith("E_STORAGE_") : e.code === code);
}
