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
  /** Who owns the host URL's fragment. Default: path mode "app"; param mode "host" (the app's hash goes into the parameter value). */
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
  hash: "app" | "host";
}

export type UrlMapping = PathMapping | ParamMapping;

/** Fills in the defaults and checks the options; throws a TypeError naming the bad option. */
export function resolveMapping(opts: UrlMappingOptions): UrlMapping {
  throw new Error("not implemented");
}

/** The binding's key: "path:/products" or "param:panel" (unique on a page per mode). */
export function bindingKey(m: UrlMapping): string {
  throw new Error("not implemented");
}

/**
 * Whether two bindings would both claim one host URL: two path bindings whose paths are equal or nested, two
 * param bindings with the same parameter. A path and a param binding never conflict.
 */
export function mappingsConflict(a: UrlMapping, b: UrlMapping): boolean {
  throw new Error("not implemented");
}

/** A matcher for host parameter names ("lang", "utm_*"), on decoded names. */
export function hostParamMatcher(patterns: readonly string[]): (name: string) => boolean {
  throw new Error("not implemented");
}

/**
 * An app route normalized in the app's own URL space (dot segments and their encoded forms resolved), as
 * path + search + hash; null when it is not a route: not starting with "/", "//", a backslash or a control
 * character, another origin after parsing, or over HISTORY_LIMITS.routeBytes.
 */
export function canonicalRoute(route: string): string | null {
  throw new Error("not implemented");
}

/**
 * The host URL (path + search + hash) for an app route, given the host's current URL (whose own parameters,
 * other parameters in param mode, and hash when it is the host's are kept). Null when the route is not a route,
 * is outside scope, or the result would leave the binding or exceed HISTORY_LIMITS.hostUrlBytes.
 * `extraHostParams` adds names treated as the host's (the parameters of param bindings on the same page).
 */
export function toHostUrl(m: UrlMapping, route: string, current: HostUrlParts, extraHostParams?: readonly string[]): string | null {
  throw new Error("not implemented");
}

/**
 * The app route for a host URL. Null when the URL is not the binding's: in path mode a path outside `path`;
 * in param mode a parameter value that is not a valid route (a missing or empty parameter is the app's root).
 */
export function fromHostUrl(m: UrlMapping, url: HostUrlParts, extraHostParams?: readonly string[]): string | null {
  throw new Error("not implemented");
}

/**
 * Whether two routes (or two host URLs) are the same: paths compared after decodePathname, search parameter by
 * parameter after decoding, hash as is.
 */
export function sameRoute(a: string, b: string): boolean {
  throw new Error("not implemented");
}
