// The scripts the runtime inserts first in an app's HTML documents (docs/design/01 §5.4, 07 §5.1–5.2, 04 §SDK.4.1):
// the host's context (theme, locale), the history shim of a bindable app, then the early diagnostics script. One function for the service worker, the dev server and
// Tauri's protocol (which ports it).

export interface InjectOptions {
  /**
   * /__graft/context.js, the host's theme and locale before the app connects. Only where it costs the document
   * nothing: not when it alone would need a nonce of its own (which makes every response differ).
   */
  context?: boolean;
  /** /__graft/history.js; "mpa" for a multi-page site (routes.mode "static"). */
  history?: "spa" | "mpa";
  /** /__graft/early.js (manifest diagnostics.early). */
  early?: boolean;
  /**
   * The frame enforces the policy as well (CSP Embedded Enforcement): a nonce of its own would make the document's CSP
   * no longer subsume the frame's, so only a nonce the policy already has is used.
   */
  embedded?: boolean;
}

export interface Injected {
  html: string;
  /** The response's CSP: the given one, or with the nonce of the inserted scripts. */
  csp: string;
  /** A fresh nonce was added: the document differs on every response (no ETag, no caching). */
  nonce: boolean;
}

type Directives = string[][];
const parse = (csp: string): Directives => csp.split(";").map((d) => d.trim().split(/\s+/)).filter((d) => d[0]);
/** The directive that decides about <script src> elements. */
const scriptList = (d: Directives) => d.find((x) => x[0] === "script-src-elem") ?? d.find((x) => x[0] === "script-src") ?? d.find((x) => x[0] === "default-src");

/** Whether a policy admits a same-origin <script src> without a nonce: 'self' and no 'strict-dynamic'. */
export function scriptsAllowed(csp: string): boolean {
  const src = scriptList(parse(csp));
  return !src || (src.includes("'self'") && !src.includes("'strict-dynamic'"));
}

/**
 * The policy with a nonce for the inserted scripts, or null where a nonce would change what the app's own scripts may
 * do: a nonce turns 'unsafe-inline' off unless the list already has a nonce, a hash or 'strict-dynamic'.
 */
export function withNonce(csp: string, nonce: string): string | null {
  const d = parse(csp);
  const src = scriptList(d);
  if (!src) return csp;
  const keyed = src.some((x) => /^'(nonce-|sha(256|384|512)-|strict-dynamic')/.test(x));
  if (src.includes("'unsafe-inline'") && !keyed) return null;
  const list = [...src.slice(1).filter((x) => x !== "'none'"), "'nonce-" + nonce + "'"];
  // default-src stays as it is for everything else; script-src takes its sources for scripts.
  if (src[0] === "default-src") d.push(["script-src", ...list]);
  else src.splice(1, src.length - 1, ...list);
  return d.map((x) => x.join(" ")).join("; ");
}

const META_CSP = /\bhttp-equiv\s*=\s*["']?content-security-policy["']?/i;
const CONTENT = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** The document with the scripts first in its head, or null when none applies or the document's policy refuses them. */
export function injectScripts(html: string, csp: string, o: InjectOptions, nonce: () => string): Injected | null {
  if (!o.history && !o.early && !o.context) return null;
  // A policy of the document's own (<meta http-equiv>) also applies, and no nonce of ours is in it.
  for (const m of tagsAt(html, /<meta\b/gi)) {
    if (!META_CSP.test(m.tag)) continue;
    const c = CONTENT.exec(m.tag);
    if (c && !scriptsAllowed(unescape(c[1] ?? c[2] ?? ""))) return null;
  }
  let n = "";
  let out = csp;
  let fresh = false;
  if (!scriptsAllowed(csp)) {
    // A nonce of the policy's own serves as it is: the CSP stays, and so does the document.
    n = /'nonce-([^']+)'/.exec(scriptList(parse(csp))!.join(" "))?.[1] ?? "";
    if (!n) {
      if (o.embedded || (!o.history && !o.early)) return null;
      n = nonce();
      fresh = true;
      const w = withNonce(csp, n);
      if (w === null) return null;
      out = w;
    }
  }
  const attr = n ? ' nonce="' + n + '"' : "";
  const tags =
    (o.context ? '<script src="/__graft/context.js"' + attr + "></script>" : "") +
    (o.history ? '<script src="/__graft/history.js"' + (o.history === "mpa" ? ' data-mode="mpa"' : "") + attr + "></script>" : "") +
    (o.early ? '<script src="/__graft/early.js"' + attr + "></script>" : "");
  return { html: insertFirst(html, tags), csp: out, nonce: fresh };
}

/**
 * Before any of the app's scripts: right after the first <head> tag outside a comment, unless a script comes before
 * it (the head starts on its own then); otherwise after the doctype, or at the start.
 */
function insertFirst(html: string, scripts: string): string {
  const at = (i: number) => html.slice(0, i) + scripts + html.slice(i);
  const inComment = (i: number) => html.lastIndexOf("<!--", i) > html.lastIndexOf("-->", i);
  for (const m of tagsAt(html, /<head[\s>]/gi)) {
    if (inComment(m.index)) continue;
    if (!/<script/i.test(html.slice(0, m.index))) return at(m.index + m.tag.length);
    break;
  }
  return at(afterDoctype(html));
}

/** The tags that start where `start` matches, up to their first ">"; scanned once, without backtracking. */
function* tagsAt(html: string, start: RegExp): Generator<{ index: number; tag: string }> {
  for (const m of html.matchAll(start)) {
    const end = html.indexOf(">", m.index);
    if (end < 0) return;
    yield { index: m.index, tag: html.slice(m.index, end + 1) };
  }
}

/** The end of a doctype that only whitespace and comments precede, or 0. */
function afterDoctype(html: string): number {
  let i = 0;
  for (;;) {
    while (i < html.length && /\s/.test(html[i]!)) i++;
    if (!html.startsWith("<!--", i)) break;
    const end = html.indexOf("-->", i + 4);
    if (end < 0) return 0;
    i = end + 3;
  }
  if (html.slice(i, i + 9).toLowerCase() !== "<!doctype") return 0;
  const end = html.indexOf(">", i + 9);
  return end < 0 ? 0 : end + 1;
}

/** A nonce: 16 random bytes, base64. */
export function makeNonce(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...b));
}
