import { GraftError } from "./errors.js";

/** Method and event names: dot-separated segments (docs/design/02 §4.4). */
export const NAME_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/i;
export const MAX_NAME_LENGTH = 128;
/** The namespace only the host's built-in services may use. */
export const RESERVED_NAMESPACE = "graft";

export function isValidName(name: unknown): name is string {
  return typeof name === "string" && name.length <= MAX_NAME_LENGTH && NAME_PATTERN.test(name);
}

export function isReservedName(name: string): boolean {
  return name === RESERVED_NAMESPACE || name.startsWith(RESERVED_NAMESPACE + ".");
}

/**
 * Throw E_INVALID_NAME for a malformed name, and E_RESERVED for a graft.* name unless
 * the caller is the host's own built-in code.
 */
export function assertName(name: unknown, what = "name", allowReserved = false): asserts name is string {
  if (!isValidName(name)) {
    throw new GraftError("E_INVALID_NAME", `invalid ${what}: ${String(name)}`, {
      hint: "Use dot-separated segments of letters, digits and '-', each starting with a letter, at most 128 characters.",
    });
  }
  if (!allowReserved && isReservedName(name)) {
    throw new GraftError("E_RESERVED", `${what} '${name}' is in the reserved graft namespace`);
  }
}

/**
 * A subscription pattern: an exact name, or a name prefix followed by ".*"
 * ("orders.*" matches "orders.created" and "orders.line.added").
 */
export function isValidPattern(pattern: unknown): pattern is string {
  if (typeof pattern !== "string") return false;
  if (pattern.endsWith(".*")) return isValidName(pattern.slice(0, -2));
  return isValidName(pattern);
}

export function assertPattern(pattern: unknown, allowReserved = true): asserts pattern is string {
  if (!isValidPattern(pattern)) {
    throw new GraftError("E_INVALID_NAME", `invalid event pattern: ${String(pattern)}`, {
      hint: "Subscribe to an exact event name, or to 'prefix.*'.",
    });
  }
  const base = pattern.endsWith(".*") ? pattern.slice(0, -2) : pattern;
  if (!allowReserved && isReservedName(base)) {
    throw new GraftError("E_RESERVED", `event pattern '${pattern}' is in the reserved graft namespace`);
  }
}

export function matchPattern(pattern: string, name: string): boolean {
  if (pattern.endsWith(".*")) return name.startsWith(pattern.slice(0, -1));
  return pattern === name;
}

// ---- App ids ----

/** appId: lowercase letters, digits, '.' and '-', 3–128 characters (docs/design/01 §2.4). */
export const APP_ID_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
export const DRAFT_SEPARATOR = "--draft-";

/** A plain appId: valid characters and no "--" (reserved for derived ids). */
export function isValidAppId(id: unknown): id is string {
  return typeof id === "string" && id.length >= 3 && id.length <= 128 && APP_ID_PATTERN.test(id) && !id.includes("--");
}

/** Split a derived (draft/preview) appId "<appId>--draft-<n>". */
export function parseDerivedAppId(id: string): { base: string; draft: number } | null {
  const i = id.indexOf(DRAFT_SEPARATOR);
  if (i < 0) return null;
  const base = id.slice(0, i);
  const n = id.slice(i + DRAFT_SEPARATOR.length);
  if (!isValidAppId(base) || !/^(0|[1-9][0-9]{0,8})$/.test(n)) return null;
  return { base, draft: Number(n) };
}

export function draftAppId(base: string, draft: number): string {
  return `${base}${DRAFT_SEPARATOR}${draft}`;
}

/** A plain or derived appId. */
export function isAnyAppId(id: unknown): id is string {
  return isValidAppId(id) || (typeof id === "string" && id.length <= 160 && parseDerivedAppId(id) !== null);
}
