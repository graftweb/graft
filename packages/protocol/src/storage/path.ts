import { storageError } from "./errors.js";

export const MAX_NAME_BYTES = 255;
export const MAX_PATH_BYTES = 4096;

const encoder = new TextEncoder();

/**
 * Normalizes a path inside a storage domain (docs/design/03 §3.3.3).
 * Segments are separated by "/"; a leading or trailing "/" is ignored; "" is the root.
 * Names are NFC-normalized. ".", "..", empty segments, NUL and "\\" are refused, so a
 * path can never leave its domain.
 */
export function normalizePath(path: string): string {
  if (typeof path !== "string") throw storageError("E_STORAGE_INVALID", "a path must be a string");
  let p = path.normalize("NFC");
  if (p.startsWith("/")) p = p.slice(1);
  if (p.endsWith("/")) p = p.slice(0, -1);
  if (p === "") return "";
  for (const seg of p.split("/")) checkName(seg, path);
  if (encoder.encode(p).length > MAX_PATH_BYTES) {
    throw storageError("E_STORAGE_INVALID", `path is longer than ${MAX_PATH_BYTES} bytes`, { path });
  }
  return p;
}

export function checkName(name: string, path = name): void {
  if (name === "" || name === "." || name === "..") {
    throw storageError("E_STORAGE_INVALID", `invalid path segment "${name}" in "${path}"`, { path });
  }
  if (name.includes("\0") || name.includes("\\") || name.includes("/")) {
    throw storageError("E_STORAGE_INVALID", `invalid character in "${name}"`, { path });
  }
  if (encoder.encode(name).length > MAX_NAME_BYTES) {
    throw storageError("E_STORAGE_INVALID", `name is longer than ${MAX_NAME_BYTES} bytes`, { path });
  }
}

export function joinPath(dir: string, name: string): string {
  return normalizePath(dir === "" ? name : `${dir}/${name}`);
}

export function parentPath(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

export function baseName(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

/** True when `path` is `prefix` or below it. */
export function isWithin(path: string, prefix: string): boolean {
  return prefix === "" || path === prefix || path.startsWith(prefix + "/");
}

export type DomainKind = "app" | "shared" | "host" | "sys";
export type DomainId = `${DomainKind}:${string}`;

const DOMAIN_RE = /^(app|shared|host|sys):(.+)$/;
/** Shared-domain names: "<namespace>/<name>", namespace like an app id, name a slug. */
const SHARED_NAME_RE = /^[a-z0-9][a-z0-9.-]*(\/[a-z0-9][a-z0-9._-]*)?$/i;

export function parseDomainId(id: string): { kind: DomainKind; name: string } {
  const m = DOMAIN_RE.exec(id);
  if (!m || m[2]!.length > 256) throw storageError("E_STORAGE_INVALID", `invalid storage domain "${id}"`, { domain: id });
  return { kind: m[1] as DomainKind, name: m[2]! };
}

export function isValidSharedName(name: string): boolean {
  return name.length <= 200 && SHARED_NAME_RE.test(name);
}
