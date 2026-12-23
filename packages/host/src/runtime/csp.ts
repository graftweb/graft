import type { Grant } from "../registry/registry.js";

/** The CSP every app document gets before its grant widens it (docs/design/01 §5.4); hosts may pass their own. */
export const BASELINE_CSP: Record<string, string[]> = {
  "default-src": ["'self'"],
  "script-src": ["'self'", "'unsafe-inline'", "'unsafe-eval'", "'wasm-unsafe-eval'", "blob:"],
  "style-src": ["'self'", "'unsafe-inline'"],
  "img-src": ["'self'", "data:", "blob:"],
  "font-src": ["'self'", "data:"],
  "media-src": ["'self'", "data:", "blob:"],
  "connect-src": ["'self'"],
  "worker-src": ["'self'", "blob:"],
  "frame-src": ["'self'"],
  "manifest-src": ["'self'"],
  "object-src": ["'none'"],
};

const TOKEN = /^[^\s;,]+$/;

/** Baseline ∪ granted sources, with base-uri, form-action and frame-ancestors forced. */
export function buildCsp(grant: Grant, hostOrigins: string[], baseline: Record<string, string[]> = BASELINE_CSP): string {
  const d = new Map<string, Set<string>>();
  for (const [k, v] of Object.entries(baseline)) d.set(k, new Set(v));
  for (const [k, v] of Object.entries(grant.csp)) {
    const s = d.get(k) ?? new Set(["'self'"]);
    for (const x of v) if (TOKEN.test(x)) { s.delete("'none'"); s.add(x); }
    d.set(k, s);
  }
  d.set("base-uri", new Set(["'self'"]));
  d.set("form-action", new Set(["'self'"]));
  d.set("frame-ancestors", new Set(hostOrigins.filter((o) => TOKEN.test(o))));
  return [...d].map(([k, v]) => k + " " + [...v].join(" ")).join("; ");
}
