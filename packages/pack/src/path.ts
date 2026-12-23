export type PathResult = { ok: true; path: string } | { ok: false; reason: string };

/**
 * A package path in normal form (docs/design/01 §2.2): absolute POSIX, NFC, no empty, "." or ".." segments,
 * no backslash, NUL or control characters, not under /__graft/.
 */
export function normalizePackagePath(input: string): PathResult {
  if (/[\u0000-\u001f\u007f]/.test(input)) return { ok: false, reason: "control character in path" };
  if (input.includes("\\")) return { ok: false, reason: "backslash in path" };
  const p = (input.startsWith("/") ? input : "/" + input).normalize("NFC");
  const segs = p.split("/").slice(1);
  if (segs.length === 0 || segs.some((s) => s === "" || s === "." || s === "..")) return { ok: false, reason: "empty, '.' or '..' segment" };
  if (segs[0] === "__graft") return { ok: false, reason: "/__graft/ is reserved for the runtime" };
  if (p.length > 1024) return { ok: false, reason: "path longer than 1024 characters" };
  return { ok: true, path: p };
}
