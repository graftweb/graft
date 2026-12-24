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

/**
 * The policy a frame's csp attribute requires (CSP Embedded Enforcement, docs/design/01 §6.3): the app's fetch
 * directives. A document loads in the frame only if its own CSP is at least as strict: the service worker's is,
 * unless the app rewrote it, and so is the loader page's (default-src 'none'). base-uri and form-action stay out:
 * default-src does not cover them, so the loader page's CSP would not be as strict; frame-ancestors cannot be
 * required by an embedder.
 */
export function embeddedCsp(grant: Grant, baseline: Record<string, string[]> = BASELINE_CSP): string {
  return buildCsp(grant, [], baseline)
    .split("; ")
    .filter((d) => !/^(base-uri|form-action|frame-ancestors)\b/.test(d))
    .join("; ");
}
