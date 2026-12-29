// The response headers of a runtime origin (docs/design/01 §3.5), one table for every deployment: the build writes
// them as _headers (Netlify, Cloudflare Pages), the Cloudflare Worker applies them, nginx.conf.example spells them out.

export const LOADER = "/__graft/init.html";

const IMMUTABLE = "public, max-age=31536000, immutable";

/** Headers on every response. */
export const COMMON = {
  "Cross-Origin-Resource-Policy": "cross-origin",
  "Origin-Agent-Cluster": "?1",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

/**
 * The loader page, which also answers every path that is not under /__graft/. no-transform keeps proxies and CDNs
 * from rewriting it: Cloudflare, for one, skips its HTML features (Web Analytics, Rocket Loader, Email Address
 * Obfuscation) on such responses, whose scripts the page's CSP would refuse anyway.
 */
export function loaderHeaders(frameAncestors = "*") {
  return {
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors " + frameAncestors,
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cache-Control": "no-cache, no-transform",
  };
}

/** Path rules: [pattern, headers]; "*" matches within one path segment. */
export const RULES = [
  ["/__graft/sw.js", { "Service-Worker-Allowed": "/", "Cache-Control": "no-cache", "Content-Type": "text/javascript; charset=utf-8" }],
  ["/__graft/init-*.js", { "Cache-Control": IMMUTABLE, "Content-Type": "text/javascript; charset=utf-8" }],
  ["/__graft/runtime.json", { "Cache-Control": "no-cache", "Content-Type": "application/json" }],
  ["/__graft/early.js", { "Cache-Control": "no-cache", "Content-Type": "text/javascript; charset=utf-8" }],
  ["/__graft/history.js", { "Cache-Control": "no-cache", "Content-Type": "text/javascript; charset=utf-8" }],
  ["/__graft/context.js", { "Cache-Control": "no-cache", "Content-Type": "text/javascript; charset=utf-8" }],
  ["/__graft/sdk/app.js", { "Cache-Control": "no-cache", "Content-Type": "text/javascript; charset=utf-8" }],
  ["/__graft/sdk/chunks/*", { "Cache-Control": IMMUTABLE, "Content-Type": "text/javascript; charset=utf-8" }],
];

/** One "*" at most, matching within a path segment. */
const matchesGlob = (pattern, path) => {
  const i = pattern.indexOf("*");
  if (i < 0) return pattern === path;
  const [a, b] = [pattern.slice(0, i), pattern.slice(i + 1)];
  return path.startsWith(a) && path.endsWith(b) && !path.slice(a.length, path.length - b.length).includes("/");
};

/** The headers of a response for a path of the runtime origin; loader: the response is the loader page. */
export function headersFor(path, { loader = false, frameAncestors = "*" } = {}) {
  const out = { ...COMMON };
  if (loader) Object.assign(out, loaderHeaders(frameAncestors));
  else for (const [p, h] of RULES) if (matchesGlob(p, path)) Object.assign(out, h);
  return out;
}
