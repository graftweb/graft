import type { CompiledRewrite, CompiledRoutes } from "./types.js";

const escapeRe = (s: string) => s.replace(/[.+^\x24{}()|[\]\\]/g, "\\$&");

/**
 * A path glob as a regular expression source matched against a whole path:
 * "**" matches across segments ("/a/**" matches "/a" and everything below), "*" within one, "?" one character.
 */
export function globToRegExpSource(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else if (out.endsWith("/") && i === glob.length - 1) {
          out = out.slice(0, -1) + "(?:/.*)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += escapeRe(c);
    }
  }
  return "^" + out + "$";
}

const PARAM = /^:([A-Za-z_][A-Za-z0-9_]*)([*+]?)$/;

/** A rewrite source ("/docs/:rest*", "/u/:id", globs allowed in other segments) as a regular expression with named groups. */
export function compileRewriteSource(source: string): string {
  const segs = source.split("/");
  let out = "";
  for (let i = 1; i < segs.length; i++) {
    const seg = segs[i]!;
    const m = PARAM.exec(seg);
    if (!m) {
      out += "/" + globToRegExpSource(seg).slice(1, -1);
    } else if (m[2] === "*") {
      out += "(?:/(?<" + m[1] + ">.*))?";
    } else if (m[2] === "+") {
      out += "/(?<" + m[1] + ">.+)";
    } else {
      out += "/(?<" + m[1] + ">[^/]+)";
    }
  }
  return "^" + (out || "/") + "$";
}

export function rewriteParams(source: string): string[] {
  return source.split("/").map((s) => PARAM.exec(s)?.[1]).filter((s): s is string => !!s);
}

export interface RouteFiles {
  has(path: string): boolean;
}

export type RouteResult =
  | { kind: "file"; path: string; status: 200 | 404 }
  | { kind: "redirect"; location: string; status: 301 }
  | { kind: "not-found" };

/** The path a URL's pathname names: percent-decoded per segment and NFC-normalized; null when it cannot be decoded. */
export function decodePathname(pathname: string): string | null {
  try {
    const p = pathname.split("/").map((s) => decodeURIComponent(s)).join("/").normalize("NFC");
    return p.startsWith("/") ? p : "/" + p;
  } catch {
    return null;
  }
}

const cache = new WeakMap<object, RegExp[]>();
function regexps(key: object, sources: string[]): RegExp[] {
  let r = cache.get(key);
  if (!r) cache.set(key, (r = sources.map((s) => new RegExp(s))));
  return r;
}

function asFile(files: RouteFiles, routes: CompiledRoutes, path: string): string | null {
  if (path.endsWith("/")) return files.has(path + "index.html") ? path + "index.html" : null;
  if (files.has(path)) return path;
  if (routes.cleanUrls && files.has(path + ".html")) return path + ".html";
  if (files.has(path + "/index.html")) return path + "/index.html";
  return null;
}

/**
 * Which file answers a request for a decoded path (docs/design/01 §5.4): the exact file, a directory's
 * index.html, a clean URL, the trailing-slash rule, the rewrites, the SPA fallback for navigations, the 404 page.
 */
export function resolveRoute(routes: CompiledRoutes, files: RouteFiles, path: string, navigate: boolean): RouteResult {
  if (!path.endsWith("/") && files.has(path)) return { kind: "file", path, status: 200 };

  if (path.endsWith("/")) {
    if (files.has(path + "index.html")) {
      if (routes.trailingSlash === "never" && path !== "/") return { kind: "redirect", location: path.slice(0, -1), status: 301 };
      return { kind: "file", path: path + "index.html", status: 200 };
    }
    if (routes.trailingSlash !== "always" && path !== "/" && routes.cleanUrls && files.has(path.slice(0, -1) + ".html")) {
      return { kind: "redirect", location: path.slice(0, -1), status: 301 };
    }
  } else {
    if (routes.cleanUrls && files.has(path + ".html")) return { kind: "file", path: path + ".html", status: 200 };
    if (files.has(path + "/index.html")) {
      if (routes.trailingSlash === "never") return { kind: "file", path: path + "/index.html", status: 200 };
      return { kind: "redirect", location: path + "/", status: 301 };
    }
  }

  const rw = regexps(routes.rewrites, routes.rewrites.map((r: CompiledRewrite) => r.source));
  for (let i = 0; i < rw.length; i++) {
    const m = rw[i]!.exec(path);
    if (!m) continue;
    const groups = m.groups ?? {};
    const dest = routes.rewrites[i]!.destination.replace(/:([A-Za-z_][A-Za-z0-9_]*)[*+]?/g, (_, n: string) => groups[n] ?? "");
    const target = asFile(files, routes, dest.replace(/\/{2,}/g, "/"));
    if (target) return { kind: "file", path: target, status: 200 };
  }

  if (navigate && routes.mode === "spa") {
    const ex = regexps(routes.exclude, routes.exclude);
    if (!ex.some((r) => r.test(path)) && files.has(routes.fallback)) return { kind: "file", path: routes.fallback, status: 200 };
  }
  if (routes.notFound && files.has(routes.notFound)) return { kind: "file", path: routes.notFound, status: 404 };
  return { kind: "not-found" };
}
