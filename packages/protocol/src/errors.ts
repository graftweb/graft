/**
 * Errors that cross a channel. Every SDK error is a GraftError with a stable code;
 * on the wire it travels as a WireError (docs/design/02 §5.6, appendix §4).
 */

export const ERROR_CODES = [
  // Communication
  "E_NOT_FOUND_METHOD",
  "E_ACCESS_DENIED",
  "E_TIMEOUT",
  "E_ABORTED",
  "E_DISCONNECTED",
  "E_TARGET_UNAVAILABLE",
  "E_HIBERNATED",
  "E_NOT_FOUND_APP",
  "E_SERIALIZE",
  "E_REMOTE",
  "E_RESERVED",
  "E_EXISTS",
  "E_INVALID_NAME",
  "E_BACKPRESSURE",
  "E_MESSAGE_TOO_LARGE",
  "E_PROTOCOL",
  "E_PROTOCOL_VERSION",
  // Registry, loading, instances
  "E_MANIFEST_INVALID",
  "E_PACKAGE_INVALID",
  "E_PACKAGE_MISMATCH",
  "E_RUNTIME_UNREACHABLE",
  "E_RUNTIME_UNSUPPORTED",
  "E_CRASHED",
  "E_SINGLE_INSTANCE",
  "E_UNSUPPORTED_OPERATION",
  // Storage
  "E_STORAGE_NOT_FOUND",
  "E_STORAGE_EXISTS",
  "E_STORAGE_NOT_DIR",
  "E_STORAGE_IS_DIR",
  "E_STORAGE_NOT_EMPTY",
  "E_STORAGE_INVALID",
  "E_STORAGE_DENIED",
  "E_STORAGE_BUSY",
  "E_STORAGE_CONFLICT",
  "E_STORAGE_QUOTA",
  "E_STORAGE_CLOSED",
  "E_STORAGE_IO",
  "E_STORAGE_UNSUPPORTED",
] as const;

export type GraftErrorCode = (typeof ERROR_CODES)[number];

/**
 * Whether code has the form of an error code. Codes this build does not know (from a
 * newer peer) are kept as they are rather than replaced; the check is a pattern so that
 * apps do not carry the whole list.
 */
export function isErrorCode(code: unknown): code is GraftErrorCode {
  return typeof code === "string" && /^E_[A-Z0-9_]{1,40}$/.test(code);
}

/** The serialized form of an error (structured-clone safe). */
export interface WireError {
  code: GraftErrorCode;
  message: string;
  /** Name of the error a remote handler threw (E_REMOTE). */
  name?: string;
  detail?: unknown;
  hint?: string;
  /** Only forwarded when the host runs in debug mode. */
  stack?: string;
  cause?: WireError;
}

export interface GraftErrorOptions {
  detail?: unknown;
  hint?: string;
  cause?: unknown;
  /** Name of the original error, for E_REMOTE. */
  remoteName?: string;
}

export class GraftError extends Error {
  readonly code: GraftErrorCode;
  readonly detail?: unknown;
  readonly hint?: string;
  /** For E_REMOTE: the name of the error the remote handler threw. */
  readonly remoteName?: string;

  constructor(code: GraftErrorCode, message: string, options: GraftErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "GraftError";
    this.code = code;
    if (options.detail !== undefined) this.detail = options.detail;
    if (options.hint !== undefined) this.hint = options.hint;
    if (options.remoteName !== undefined) this.remoteName = options.remoteName;
  }
}

export function isGraftError(value: unknown, code?: GraftErrorCode): value is GraftError {
  return value instanceof GraftError && (code === undefined || value.code === code);
}

/**
 * Serialize anything thrown into a WireError. A GraftError keeps its code; any other
 * value becomes E_REMOTE with its name and message. Stacks are included only when
 * includeStack is set (the host's debug mode), since they leak the other side's code.
 */
export function toWireError(error: unknown, includeStack = false, depth = 0): WireError {
  let wire: WireError;
  if (error instanceof GraftError) {
    wire = { code: error.code, message: error.message };
    if (error.remoteName !== undefined) wire.name = error.remoteName;
    if (error.detail !== undefined) wire.detail = cloneable(error.detail);
    if (error.hint !== undefined) wire.hint = error.hint;
  } else if (error instanceof Error) {
    wire = { code: "E_REMOTE", message: error.message, name: error.name };
  } else {
    wire = { code: "E_REMOTE", message: typeof error === "string" ? error : String(error) };
  }
  if (includeStack && error instanceof Error && typeof error.stack === "string") wire.stack = error.stack;
  const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
  if (cause !== undefined && depth < 4) wire.cause = toWireError(cause, includeStack, depth + 1);
  return wire;
}

/** Rebuild a GraftError from its wire form. A value that is not an error code becomes E_PROTOCOL. */
export function fromWireError(wire: unknown): GraftError {
  if (!wire || typeof wire !== "object") return new GraftError("E_PROTOCOL", "malformed error");
  const w = wire as Partial<WireError>;
  const code = isErrorCode(w.code) ? w.code : "E_PROTOCOL";
  const message = typeof w.message === "string" ? w.message : "";
  const options: GraftErrorOptions = {};
  if (w.detail !== undefined) options.detail = w.detail;
  if (typeof w.hint === "string") options.hint = w.hint;
  if (typeof w.name === "string") options.remoteName = w.name;
  if (w.cause !== undefined) options.cause = fromWireError(w.cause);
  const error = new GraftError(code, message, options);
  if (typeof w.stack === "string") error.stack = w.stack;
  return error;
}

/** Keep only a structured-clone-safe copy of detail; drop it if it cannot be cloned. */
function cloneable(value: unknown): unknown {
  try {
    return typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
}
