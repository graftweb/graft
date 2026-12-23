import type { BootPolicy } from "@graftweb/protocol";
import type { RuntimeFile, RuntimeIndex } from "./shared.js";

export type ByteRange = { start: number; end: number };

/** A single "bytes=" range against a size: the range, "none" when absent, "invalid" for 416. Multiple ranges are served whole. */
export function parseRange(header: string | null, size: number): ByteRange | "none" | "invalid" {
  if (!header) return "none";
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return "none";
  const [, a, b] = m;
  if (a === "" && b === "") return "invalid";
  let start: number;
  let end: number;
  if (a === "") {
    const n = Number(b);
    if (n === 0) return "invalid";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  }
  if (start >= size || start > end) return "invalid";
  return { start, end };
}

/** Types a browser renders as a document that can run script: they get the app's whole CSP. */
export const isDocumentType = (t: string) =>
  /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml|application\/[a-z0-9.-]+\+xml)\s*(;|$)/i.test(t);

/** Every other response still says who may frame it, should it be opened as a document anyway. */
export function frameAncestors(hostOrigins: string[]): string {
  const list = hostOrigins.filter((o) => /^[^\s;,]+$/.test(o));
  return "frame-ancestors " + (list.length ? list.join(" ") : "'none'");
}

/** Response headers of a file (docs/design/01 §5.4): Graft's security headers, then the app's allowed ones. */
export function fileHeaders(idx: RuntimeIndex, path: string, f: RuntimeFile, policy: BootPolicy = idx.policy): Headers {
  const h = new Headers();
  h.set("content-type", f.t);
  h.set("etag", '"' + f.h + '"');
  h.set("cache-control", "no-cache");
  h.set("x-content-type-options", "nosniff");
  h.set("origin-agent-cluster", "?1");
  h.set("referrer-policy", "no-referrer");
  if (policy.corp) h.set("cross-origin-resource-policy", "cross-origin");
  if (isDocumentType(f.t)) {
    h.set("content-security-policy", policy.csp);
    if (policy.coep) h.set("cross-origin-embedder-policy", policy.coep);
  } else {
    h.set("content-security-policy", frameAncestors(idx.env.hostOrigins));
  }
  for (const rule of idx.headers) {
    if (!new RegExp(rule.source).test(path)) continue;
    for (const [k, v] of Object.entries(rule.headers)) h.set(k, v);
  }
  return h;
}
