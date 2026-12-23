/**
 * Storage error codes (docs/design/03 §3.5.2). Every storage failure is a GraftError
 * whose code is one of these; `detail.errno` carries the POSIX name for fs-style adapters.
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
} as const;

export type StorageErrorCode = keyof typeof STORAGE_ERRNO;
/** Codes shared with the rest of Graft that storage calls can also fail with. */
export type StorageCallErrorCode = StorageErrorCode | "E_TIMEOUT" | "E_ABORTED" | "E_DISCONNECTED";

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

/** The structured-clone form of a storage error, as sent on the data-plane port. */
export interface WireStorageError {
  code: StorageCallErrorCode;
  message: string;
  detail?: StorageErrorDetail;
  hint?: string;
}

export class StorageError extends Error {
  override readonly name = "GraftError";
  readonly code: StorageCallErrorCode;
  readonly detail: StorageErrorDetail;
  readonly hint: string | undefined;

  constructor(code: StorageCallErrorCode, message: string, detail: StorageErrorDetail = {}, hint?: string) {
    super(message);
    this.code = code;
    const errno = (STORAGE_ERRNO as Record<string, string>)[code];
    this.detail = errno && detail.errno === undefined ? { errno, ...detail } : detail;
    this.hint = hint;
  }

  toWire(): WireStorageError {
    const w: WireStorageError = { code: this.code, message: this.message, detail: this.detail };
    if (this.hint !== undefined) w.hint = this.hint;
    return w;
  }

  static fromWire(w: WireStorageError): StorageError {
    return new StorageError(w.code, w.message, w.detail ?? {}, w.hint);
  }
}

export function storageError(
  code: StorageCallErrorCode,
  message: string,
  detail?: StorageErrorDetail,
  hint?: string,
): StorageError {
  return new StorageError(code, message, detail, hint);
}

/** Turns anything thrown by a backend into a StorageError, keeping storage errors as they are. */
export function toStorageError(e: unknown, detail?: StorageErrorDetail): StorageError {
  if (e instanceof StorageError) return e;
  const name = (e as { name?: unknown } | null)?.name;
  const message = (e as { message?: unknown } | null)?.message;
  if (name === "QuotaExceededError") {
    return new StorageError("E_STORAGE_QUOTA", "the browser's storage quota for the host origin is exhausted", {
      ...detail,
      reason: "origin-quota",
    });
  }
  return new StorageError("E_STORAGE_IO", typeof message === "string" ? message : String(e), {
    ...detail,
    cause: typeof name === "string" ? name : "Error",
  });
}

export function isStorageError(e: unknown, code?: StorageCallErrorCode): e is StorageError {
  return e instanceof StorageError && (code === undefined || e.code === code);
}
