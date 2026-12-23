import { parseDerivedAppId } from "./names.js";
import type { Source } from "./source.js";

/**
 * Who may call a method or subscribe to an event (docs/design/02 §7.2):
 * "*" (every app), "host" (the host only), or a list of "host", exact appIds and
 * prefix patterns ending in ".*".
 */
export type AccessList = "*" | "host" | ReadonlyArray<string>;

export function isAccessList(value: unknown): value is AccessList {
  if (value === "*" || value === "host") return true;
  return Array.isArray(value) && value.every((v) => typeof v === "string" && v.length > 0 && v.length <= 160);
}

/**
 * Whether source is allowed by list. The host is matched only by "host" or "*" here;
 * the router lets the host through regardless. A derived appId ("<appId>--draft-<n>")
 * is a principal of its own: prefix patterns never match it, only its exact id or "*".
 */
export function matchAccess(list: AccessList, source: Source): boolean {
  if (list === "*") return true;
  if (source.kind === "host") return list === "host" || list.includes("host");
  if (list === "host") return false;
  const id = source.appId;
  const derived = parseDerivedAppId(id) !== null;
  for (const entry of list) {
    if (entry === "*" || entry === id) return true;
    if (!derived && entry.endsWith(".*") && id.startsWith(entry.slice(0, -1))) return true;
  }
  return false;
}
