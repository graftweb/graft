/** The manifest's file name, schema URLs, id pattern and limits: what the package entry exports without validateManifest. */
export const MANIFEST_SCHEMA_URL = "https://cdn.jsdelivr.net/npm/@graftweb/protocol@0/schema/graft.v1.json";
/** Former $schema URLs: still accepted, with a warning; graft.dev is not Graft's domain. */
export const LEGACY_MANIFEST_SCHEMA_URLS = ["https://graft.dev/schema/graft.v1.json"];
export const MANIFEST_FILE = "/graft.json";

/** appId: [a-z0-9.-], 3–128 characters, starting and ending with a letter or digit, no "--" (kept for derived ids). */
export const APP_ID = /^[a-z0-9](?:[a-z0-9.-]{1,126})[a-z0-9]$/;

/** Headers an app may set on its files; security headers are Graft's (docs/design/01 §2.4). */
export const ALLOWED_HEADERS = ["content-type", "cache-control", "content-language", "content-disposition", "link", "x-robots-tag"];
/** CSP directives an app may ask to widen; the host decides what it grants. */
export const CSP_DIRECTIVES = [
  "connect-src", "img-src", "media-src", "font-src", "style-src", "script-src", "worker-src", "frame-src", "manifest-src", "object-src",
];

/** Parses a size such as 200MB, "1.5 GiB" or a number of bytes. */
export function parseSize(v: string | number): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
  // Trimmed first: \s* at both ends of the pattern backtracks polynomially on long runs of spaces.
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib|tb|tib)?$/i.exec(v.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] ?? "b").toLowerCase();
  const mul: Record<string, number> = {
    b: 1, kb: 1e3, kib: 1024, mb: 1e6, mib: 1024 ** 2, gb: 1e9, gib: 1024 ** 3, tb: 1e12, tib: 1024 ** 4,
  };
  return Math.floor(n * mul[unit]!);
}
