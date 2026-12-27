import { decodePathname, HISTORY_LIMITS } from "@graftweb/protocol";

/**
 * Route binding's URL mapping (docs/design/07 §3): pure functions between a host URL and the route of the app
 * bound to it. Two modes, chosen by the host:
 * - path: a host path prefix (`path`) maps to the app's routes under `scope`; the app's query parameters share
 *   the host's search, with the app's own parameters prefixed (`paramPrefix`) when they collide with `hostParams`.
 * - param: the app route is encoded into one query parameter of the host URL (`param`); the rest of the host URL
 *   is the host's.
 * Routes and URLs are in their percent-encoded form; joins never decode and re-encode, comparisons decode
 * (decodePathname for paths, parameter by parameter for search).
 */

/** The host URL parts a mapping reads and writes (encoded, as in location). */
export interface HostUrlParts {
  pathname: string;
  /** "" or starting with "?". */
  search: string;
  /** "" or starting with "#". */
  hash: string;
}

interface CommonMappingOptions {
  /** App route prefix that is mapped. Default "/". */
  scope?: string;
  /**
   * Who owns the host URL's fragment: "app" (default for path bindings) or "host". A param binding can only be
   * "host": the app's hash is in the parameter value.
   */
  hash?: "app" | "host";
}

/** Path binding: the app's routes under scope ↔ host paths under path. */
export interface PathMappingOptions extends CommonMappingOptions {
  path: string;
  /** "app" (default): the search is the app's, except hostParams; "host": the app route has no search. */
  search?: "app" | "host";
  /** The host's own query parameter names; a trailing "*" matches a prefix ("utm_*"). */
  hostParams?: string[];
  /** Prefix of the app's parameters that collide with hostParams (or start with the prefix). Default "app.". */
  paramPrefix?: string;
  /** The host URL of the app's root: path ("never", default) or path + "/" ("always"). */
  trailingSlash?: "never" | "always";
}

/** Query parameter binding: the app route is the value of one host query parameter. */
export interface ParamMappingOptions extends CommonMappingOptions {
  param: string;
}

export type UrlMappingOptions = PathMappingOptions | ParamMappingOptions;

/** A mapping with its defaults filled in and its options checked. */
export interface PathMapping {
  mode: "path";
  /** Normalized: encoded, starting with "/", no trailing "/" (except "/" itself). */
  path: string;
  scope: string;
  search: "app" | "host";
  hash: "app" | "host";
  hostParams: string[];
  paramPrefix: string;
  trailingSlash: "never" | "always";
}

export interface ParamMapping {
  mode: "param";
  param: string;
  scope: string;
}

export type UrlMapping = PathMapping | ParamMapping;

const APP_BASE = "https://app.invalid";
const HOST_BASE = "https://host.invalid";
const CONTROL = /[\u0000-\u001f\u007f]/;
const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

const decodeSegment = (s: string) => {
  try {
    return decodeURIComponent(s).normalize("NFC");
  } catch {
    return s;
  }
};
/** Form decoding of a query name or value ("+" is a space); null when the percent-encoding is broken. */
const decodeForm = (s: string): string | null => {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return null;
  }
};

interface QueryPair {
  /** The pair as written ("name=value" or "name"). */
  raw: string;
  rawName: string;
  /** Decoded name (the raw one when its encoding is broken). */
  name: string;
  rawValue: string | null;
}

function parsePairs(search: string): QueryPair[] {
  const s = search.startsWith("?") ? search.slice(1) : search;
  if (!s) return [];
  return s.split("&").filter(Boolean).map((raw) => {
    const eq = raw.indexOf("=");
    const rawName = eq < 0 ? raw : raw.slice(0, eq);
    return { raw, rawName, name: decodeForm(rawName) ?? rawName, rawValue: eq < 0 ? null : raw.slice(eq + 1) };
  });
}

const joinSearch = (pairs: string[]) => (pairs.length ? "?" + pairs.join("&") : "");

/** path, search and hash of a route or URL path (search with "?", hash with "#", or ""). */
function split(r: string): HostUrlParts {
  const h = r.indexOf("#");
  const beforeHash = h < 0 ? r : r.slice(0, h);
  const q = beforeHash.indexOf("?");
  return {
    pathname: q < 0 ? beforeHash : beforeHash.slice(0, q),
    search: q < 0 ? "" : beforeHash.slice(q),
    hash: h < 0 ? "" : r.slice(h),
  };
}

/**
 * The part of pathname below prefix, compared segment by segment after decoding: "" for the prefix itself,
 * "/..." below it, null outside. A prefix of "/" holds every path (its rest is the path).
 */
function below(pathname: string, prefix: string): string | null {
  if (prefix === "/") return pathname;
  const want = prefix.split("/").slice(1);
  const have = pathname.split("/").slice(1);
  if (have.length < want.length) return null;
  for (let i = 0; i < want.length; i++) if (decodeSegment(have[i]!) !== decodeSegment(want[i]!)) return null;
  const rest = have.slice(want.length);
  return rest.length ? "/" + rest.join("/") : "";
}

/** prefix ⊕ rest, where rest is "" or "/..." and "" or "/" is the prefix's root. */
function join(prefix: string, rest: string): string {
  if (rest === "" || rest === "/") return prefix;
  return prefix === "/" ? rest : prefix + rest;
}

/** A path option (path, scope): encoded, without a trailing "/" except "/" itself. */
function normalizePath(what: string, v: unknown): string {
  if (typeof v !== "string" || !v.startsWith("/") || v.startsWith("//") || v.includes("\\") || CONTROL.test(v) || /[?#]/.test(v)) {
    throw new TypeError(what + ' must be a path starting with "/", such as "/products", without "//", "\\", "?" or "#"');
  }
  if (v.split("/").some((s) => { const d = decodeSegment(s); return d === "." || d === ".."; })) {
    throw new TypeError(what + " must not contain . or .. segments");
  }
  const p = new URL(v, HOST_BASE).pathname;
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

function oneOf<T extends string>(what: string, v: unknown, allowed: readonly T[], d: T): T {
  if (v === undefined) return d;
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) {
    throw new TypeError(what + " must be " + allowed.map((a) => '"' + a + '"').join(" or "));
  }
  return v as T;
}

function queryName(what: string, v: unknown): string {
  if (typeof v !== "string" || !v || /[&=#]/.test(v) || CONTROL.test(v)) {
    throw new TypeError(what + ' must be a non-empty query parameter name without "&", "=" or "#"');
  }
  return v;
}

/** Fills in the defaults and checks the options; throws a TypeError naming the bad option. */
export function resolveMapping(opts: UrlMappingOptions): UrlMapping {
  const o = opts as Partial<PathMappingOptions & ParamMappingOptions>;
  if ((o.path === undefined) === (o.param === undefined)) throw new TypeError("a binding has either path or param");
  const scope = o.scope === undefined ? "/" : normalizePath("scope", o.scope);
  if (o.param !== undefined) {
    if (oneOf("hash", o.hash, ["host"] as const, "host") !== "host") throw new TypeError('a param binding\'s hash is "host"');
    return { mode: "param", param: queryName("param", o.param), scope };
  }
  const paramPrefix = o.paramPrefix === undefined ? "app." : queryName("paramPrefix", o.paramPrefix);
  if (o.hostParams !== undefined && !Array.isArray(o.hostParams)) throw new TypeError("hostParams must be an array of parameter names");
  const hostParams = (o.hostParams ?? []).map((p, i) => {
    const n = queryName("hostParams." + i, p);
    if (n.slice(0, -1).includes("*")) throw new TypeError('hostParams.' + i + ': "*" may only end a name');
    const stem = n.endsWith("*") ? n.slice(0, -1) : null;
    // A host parameter that starts with the prefix, or a pattern that matches names starting with it, would make
    // the prefixing irreversible: Host → app strips the prefix before it looks at hostParams.
    if (stem === null ? n.startsWith(paramPrefix) : paramPrefix.startsWith(stem) || stem.startsWith(paramPrefix)) {
      throw new TypeError('hostParams.' + i + ' ("' + n + '") overlaps paramPrefix ("' + paramPrefix + '")');
    }
    return n;
  });
  return {
    mode: "path",
    path: normalizePath("path", o.path),
    scope,
    search: oneOf("search", o.search, ["app", "host"] as const, "app"),
    hash: oneOf("hash", o.hash, ["app", "host"] as const, "app"),
    hostParams,
    paramPrefix,
    trailingSlash: oneOf("trailingSlash", o.trailingSlash, ["never", "always"] as const, "never"),
  };
}

/** The binding's key: "path:/products" or "param:panel" (unique on a page per mode). */
export function bindingKey(m: UrlMapping): string {
  return m.mode === "path" ? "path:" + m.path : "param:" + m.param;
}

/**
 * Whether two bindings would both claim one host URL: two path bindings whose paths are equal or nested, two
 * param bindings with the same parameter. A path and a param binding never conflict.
 */
export function mappingsConflict(a: UrlMapping, b: UrlMapping): boolean {
  if (a.mode === "path" && b.mode === "path") return below(a.path, b.path) !== null || below(b.path, a.path) !== null;
  if (a.mode === "param" && b.mode === "param") return a.param === b.param;
  return false;
}

/** A matcher for host parameter names ("lang", "utm_*"), on decoded names. */
export function hostParamMatcher(patterns: readonly string[]): (name: string) => boolean {
  const exact = new Set<string>();
  const stems: string[] = [];
  for (const p of patterns) {
    if (p.endsWith("*")) stems.push(p.slice(0, -1));
    else exact.add(p);
  }
  return (name) => exact.has(name) || stems.some((s) => name.startsWith(s));
}

/**
 * An app route normalized in the app's own URL space (dot segments and their encoded forms resolved), as
 * path + search + hash; null when it is not a route: not starting with "/", "//", a backslash or a control
 * character, another origin after parsing, or over HISTORY_LIMITS.routeBytes.
 */
export function canonicalRoute(route: string): string | null {
  if (typeof route !== "string" || !route.startsWith("/") || route.startsWith("//") || route.includes("\\") || CONTROL.test(route)) return null;
  let u: URL;
  try {
    u = new URL(route, APP_BASE);
  } catch {
    return null;
  }
  if (u.origin !== APP_BASE) return null;
  const out = u.pathname + u.search + u.hash;
  if (out.startsWith("//") || utf8Bytes(out) > HISTORY_LIMITS.routeBytes) return null;
  return out;
}

/**
 * The host URL (path + search + hash) for an app route, given the host's current URL (whose own parameters,
 * other parameters in param mode, and hash when it is the host's are kept). Null when the route is not a route,
 * is outside scope, or the result would leave the binding or exceed HISTORY_LIMITS.hostUrlBytes.
 * `extraHostParams` adds names treated as the host's (the parameters of param bindings on the same page).
 */
export function toHostUrl(m: UrlMapping, route: string, current: HostUrlParts, extraHostParams: readonly string[] = []): string | null {
  const r = canonicalRoute(route);
  if (r === null) return null;
  const app = split(r);
  const rest = below(app.pathname, m.scope);
  if (rest === null) return null;
  let url: string;
  if (m.mode === "param") {
    const value = (rest === "" ? "/" : rest) + app.search + app.hash;
    const out: string[] = [];
    let placed = value === "/";
    const mine = encodeURIComponent(m.param) + "=" + encodeURIComponent(value);
    for (const p of parsePairs(current.search)) {
      if (p.name !== m.param) out.push(p.raw);
      else if (!placed) { out.push(mine); placed = true; }
    }
    if (!placed) out.push(mine);
    url = current.pathname + joinSearch(out) + current.hash;
  } else {
    const root = rest === "" || rest === "/";
    const path = root ? (m.path !== "/" && m.trailingSlash === "always" ? m.path + "/" : m.path) : join(m.path, rest);
    // Joined from an already normalized route; parsed again so that nothing in it can lead out of the binding.
    if (below(new URL(path, HOST_BASE).pathname, m.path) === null) return null;
    const isHost = hostParamMatcher([...m.hostParams, ...extraHostParams]);
    const prefix = m.paramPrefix;
    let search: string;
    if (m.search === "host") search = current.search;
    else {
      const out = parsePairs(current.search).filter((p) => isHost(p.name) && !p.name.startsWith(prefix)).map((p) => p.raw);
      const enc = encodeURIComponent(prefix);
      for (const p of parsePairs(app.search)) out.push(isHost(p.name) || p.name.startsWith(prefix) ? enc + p.raw : p.raw);
      search = joinSearch(out);
    }
    url = path + search + (m.hash === "app" ? app.hash : current.hash);
  }
  return utf8Bytes(url) > HISTORY_LIMITS.hostUrlBytes ? null : url;
}

/**
 * The app route for a host URL. Null when the URL is not the binding's: in path mode a path outside `path`;
 * in param mode a parameter value that is not a valid route, which the binding treats as the app's root with a
 * diagnostic (a missing or empty parameter is the root). The value is form-decoded: a "+" is a space.
 */
export function fromHostUrl(m: UrlMapping, url: HostUrlParts, extraHostParams: readonly string[] = []): string | null {
  if (m.mode === "param") {
    const pair = parsePairs(url.search).find((p) => p.name === m.param);
    const value = pair?.rawValue ? decodeForm(pair.rawValue) : "/";
    if (value === null || !value.startsWith("/")) return null;
    const v = canonicalRoute(value);
    if (v === null) return null;
    const app = split(v);
    const route = canonicalRoute(join(m.scope, app.pathname) + app.search + app.hash);
    return route !== null && below(split(route).pathname, m.scope) !== null ? route : null;
  }
  const rest = below(url.pathname, m.path);
  if (rest === null) return null;
  let search = "";
  if (m.search === "app") {
    const isHost = hostParamMatcher([...m.hostParams, ...extraHostParams]);
    const prefix = m.paramPrefix;
    const enc = encodeURIComponent(prefix);
    const out: string[] = [];
    for (const p of parsePairs(url.search)) {
      if (p.name.startsWith(prefix)) {
        // One layer of the prefix comes off: as written when it is written plainly, otherwise from the decoded name.
        if (p.rawName.startsWith(enc)) out.push(p.raw.slice(enc.length));
        else out.push(encodeURIComponent(p.name.slice(prefix.length)) + p.raw.slice(p.rawName.length));
      } else if (!isHost(p.name)) out.push(p.raw);
    }
    search = joinSearch(out);
  }
  return canonicalRoute(join(m.scope, rest) + search + (m.hash === "app" ? url.hash : ""));
}

/**
 * Whether two routes (or two host URLs) are the same: paths compared after decodePathname, search parameter by
 * parameter after decoding, hash as is.
 */
export function sameRoute(a: string, b: string): boolean {
  const x = split(a);
  const y = split(b);
  if (x.hash !== y.hash) return false;
  if ((decodePathname(x.pathname) ?? x.pathname) !== (decodePathname(y.pathname) ?? y.pathname)) return false;
  const px = parsePairs(x.search);
  const py = parsePairs(y.search);
  if (px.length !== py.length) return false;
  return px.every((p, i) => {
    const q = py[i]!;
    return p.name === q.name && (decodeForm(p.rawValue ?? "") ?? p.rawValue) === (decodeForm(q.rawValue ?? "") ?? q.rawValue);
  });
}
