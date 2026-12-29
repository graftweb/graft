import { NAME_PATTERN as NAME } from "../names.js";
import { ALLOWED_HEADERS, APP_ID, CSP_DIRECTIVES, LEGACY_MANIFEST_SCHEMA_URLS, MANIFEST_SCHEMA_URL, parseSize } from "./constants.js";
import { PATTERN_LIMITS, patternProblem } from "./patterns.js";
import { compileRewriteSource, globToRegExpSource, rewriteParams } from "./routes.js";
import type { CompiledHeaderRule, GraftManifest, ManifestIssue, ResolvedManifest } from "./types.js";

// The @graftweb/protocol/manifest entry: validation stays out of the package entry, so that bundlers which split by
// file (esbuild) keep it out of every chunk that imports the entry (docs/design/04 §SDK.2).
export { manifestSchema } from "./schema.js";
export { compiledPatternProblem, PATTERN_LIMITS, patternProblem } from "./patterns.js";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const USE_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*(\.\*)?$/i;
/** Shared storage domain names: "<namespace>/<name>" (docs/design/03 §3.3.2). */
const SHARED_NAME = /^[a-z0-9][a-z0-9.-]*\/[a-z0-9][a-z0-9._-]*$/i;
const FEATURE = /^[a-z][a-z0-9-]*$/;
/** Keys of extensions: a platform's name or reverse domain name, such as "bizsnap" or "com.acme.portal". */
const EXTENSION_KEY = /^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)*$/;

const KNOWN = new Set([
  "$schema", "graft", "id", "version", "name", "description", "icon", "entry", "routes", "headers", "csp", "permissions", "storage",
  "exports", "uses", "activation", "wakeOn", "preload", "diagnostics", "instances", "isolation", "update", "requires",
  "routing", "extensions",
]);
const ROUTING_KNOWN = new Set(["bindable"]);

export interface ValidateOptions {
  /** The package's paths, to check that entry, fallback, icon and notFound exist and to pick defaults. */
  files?: Iterable<string>;
}

export type ValidateResult =
  | { ok: true; manifest: ResolvedManifest; issues: ManifestIssue[] }
  | { ok: false; issues: ManifestIssue[] };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Validates a parsed graft.json, fills in defaults and compiles its rules (docs/design/01 §2.4). */
export function validateManifest(input: unknown, opts: ValidateOptions = {}): ValidateResult {
  const issues: ManifestIssue[] = [];
  const err = (path: string, code: string, message: string, hint?: string) =>
    issues.push({ severity: "error", path, code, message, ...(hint ? { hint } : {}) });
  const warn = (path: string, code: string, message: string, hint?: string) =>
    issues.push({ severity: "warning", path, code, message, ...(hint ? { hint } : {}) });
  const files = opts.files ? new Set(opts.files) : null;

  if (!isObj(input)) {
    err("", "type", "graft.json must be a JSON object");
    return { ok: false, issues };
  }
  const m = input as GraftManifest;

  if (m.graft !== 1) err("graft", "graft", "graft must be 1 (the manifest format version)", 'Add "graft": 1');
  if (typeof m.id !== "string" || !APP_ID.test(m.id)) {
    err("id", "id", "id must be 3–128 characters of a–z, 0–9, '.' and '-', starting and ending with a letter or digit",
      'Use a reverse domain name such as "com.example.my-app"');
  } else if (m.id.includes("--")) {
    err("id", "id", 'id must not contain "--": it is kept for derived ids such as "<id>--draft-1"');
  }
  if (typeof m.version !== "string" || !SEMVER.test(m.version)) err("version", "version", "version must be a semantic version such as 1.0.0");

  if (typeof m.$schema === "string" && LEGACY_MANIFEST_SCHEMA_URLS.includes(m.$schema)) {
    warn("$schema", "schema-url", "$schema is a former URL of the manifest schema, on a domain Graft does not control",
      'Use "$schema": "' + MANIFEST_SCHEMA_URL + '"');
  }
  for (const k of Object.keys(m)) if (!KNOWN.has(k)) warn(k, "unknown-field", 'Unknown field "' + k + '" is kept but ignored');

  const str = (path: string, v: unknown): string | undefined => {
    if (v === undefined) return undefined;
    if (typeof v !== "string") { err(path, "type", path + " must be a string"); return undefined; }
    return v;
  };
  const bool = (path: string, v: unknown, d: boolean): boolean => {
    if (v === undefined) return d;
    if (typeof v !== "boolean") { err(path, "type", path + " must be true or false"); return d; }
    return v;
  };
  const oneOf = <T extends string>(path: string, v: unknown, allowed: readonly T[], d: T): T => {
    if (v === undefined) return d;
    if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) {
      err(path, "enum", path + " must be one of " + allowed.map((a) => '"' + a + '"').join(", "));
      return d;
    }
    return v as T;
  };
  const strings = (path: string, v: unknown, re?: RegExp, what?: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v)) { err(path, "type", path + " must be an array of strings"); return []; }
    const out: string[] = [];
    v.forEach((s, i) => {
      if (typeof s !== "string") err(path + "." + i, "type", "must be a string");
      else if (re && !re.test(s)) err(path + "." + i, "pattern", '"' + s + '" is not ' + (what ?? "valid"));
      else out.push(s);
    });
    return out;
  };
  const filePath = (path: string, v: unknown, mustExist: boolean): string | undefined => {
    const s = str(path, v);
    if (s === undefined) return undefined;
    if (!s.startsWith("/") || s.includes("\\") || s.split("/").some((seg) => seg === "." || seg === "..")) {
      err(path, "path", path + ' must be an absolute path in the package, such as "/index.html"');
      return undefined;
    }
    if (mustExist && files && !files.has(s)) err(path, "missing-file", path + ' names "' + s + '", which is not in the package');
    return s;
  };

  const name = str("name", m.name);
  const description = str("description", m.description);
  const icon = filePath("icon", m.icon, true);
  const entry = filePath("entry", m.entry, false) ?? "/index.html";
  if (files && !files.has(entry)) err("entry", "missing-file", 'The entry "' + entry + '" is not in the package', 'Add "' + entry + '" or set "entry"');

  // Path patterns become regular expressions: bounded so that matching one cannot hang (PATTERN_LIMITS).
  const pattern = (path: string, source: string): boolean => {
    const why = patternProblem(source);
    if (why) err(path, "pattern-limit", '"' + source + '" is ' + why, "Split it into several simpler patterns");
    return !why;
  };
  const tooMany = (path: string, v: unknown) => {
    if (Array.isArray(v) && v.length > PATTERN_LIMITS.rules) err(path, "pattern-limit", path + " has more than " + PATTERN_LIMITS.rules + " rules");
  };

  // routes
  const r = m.routes;
  if (r !== undefined && !isObj(r)) err("routes", "type", "routes must be an object");
  const ro = isObj(r) ? r : {};
  const mode = oneOf("routes.mode", ro.mode, ["spa", "static"] as const, files && !files.has("/index.html") && entry !== "/index.html" ? "static" : "spa");
  const fallback = filePath("routes.fallback", ro.fallback, true) ?? entry;
  const exclude = strings("routes.exclude", ro.exclude).filter((g, i) => {
    if (!g.startsWith("/")) { err("routes.exclude", "path", '"' + g + '" must start with "/"'); return false; }
    return pattern("routes.exclude." + i, g);
  }).map(globToRegExpSource);
  tooMany("routes.exclude", ro.exclude);
  const cleanUrls = bool("routes.cleanUrls", ro.cleanUrls, true);
  const trailingSlash = oneOf("routes.trailingSlash", ro.trailingSlash, ["auto", "always", "never"] as const, "auto");
  let notFound = filePath("routes.notFound", ro.notFound, true);
  if (ro.notFound === undefined && files?.has("/404.html")) notFound = "/404.html";
  const rewrites: { source: string; destination: string }[] = [];
  if (ro.rewrites !== undefined) {
    tooMany("routes.rewrites", ro.rewrites);
    if (!Array.isArray(ro.rewrites)) err("routes.rewrites", "type", "routes.rewrites must be an array");
    else ro.rewrites.forEach((rw: unknown, i: number) => {
      const p = "routes.rewrites." + i;
      if (!isObj(rw) || typeof rw.source !== "string" || typeof rw.destination !== "string") {
        err(p, "type", "a rewrite is { source, destination }");
        return;
      }
      if (!rw.source.startsWith("/") || !rw.destination.startsWith("/")) { err(p, "path", "source and destination must start with \"/\""); return; }
      if (!pattern(p + ".source", rw.source)) return;
      const params = new Set(rewriteParams(rw.source));
      for (const used of rw.destination.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)) {
        if (!params.has(used[1]!)) err(p + ".destination", "param", 'destination uses ":' + used[1] + '", which source does not define');
      }
      rewrites.push({ source: compileRewriteSource(rw.source), destination: rw.destination });
    });
  }

  // headers
  const headers: CompiledHeaderRule[] = [];
  if (m.headers !== undefined) {
    tooMany("headers", m.headers);
    if (!Array.isArray(m.headers)) err("headers", "type", "headers must be an array");
    else m.headers.forEach((h: unknown, i: number) => {
      const p = "headers." + i;
      if (!isObj(h) || typeof h.source !== "string" || !isObj(h.headers)) { err(p, "type", "a header rule is { source, headers }"); return; }
      if (!h.source.startsWith("/")) { err(p + ".source", "path", 'source must start with "/"'); return; }
      if (!pattern(p + ".source", h.source)) return;
      const kept: Record<string, string> = {};
      for (const [k, val] of Object.entries(h.headers)) {
        if (typeof val !== "string") { err(p + ".headers." + k, "type", "header values are strings"); continue; }
        if (!ALLOWED_HEADERS.includes(k.toLowerCase())) {
          warn(p + ".headers." + k, "header-not-allowed", 'Header "' + k + '" is set by Graft or not allowed; it is ignored');
          continue;
        }
        kept[k.toLowerCase()] = val;
      }
      headers.push({ source: globToRegExpSource(h.source), headers: kept });
    });
  }

  // csp
  const csp: Record<string, string[]> = {};
  if (m.csp !== undefined) {
    if (!isObj(m.csp)) err("csp", "type", "csp must be an object of directive → sources");
    else for (const [d, list] of Object.entries(m.csp)) {
      if (!CSP_DIRECTIVES.includes(d)) { warn("csp." + d, "csp-directive", 'CSP directive "' + d + '" cannot be widened by an app; it is ignored'); continue; }
      const vals = strings("csp." + d, list);
      if (vals.some((x) => /[;,\s]/.test(x))) { err("csp." + d, "csp-source", "each source is one token without spaces, ';' or ','"); continue; }
      csp[d] = vals;
    }
  }

  // permissions
  const pe = isObj(m.permissions) ? m.permissions : {};
  if (m.permissions !== undefined && !isObj(m.permissions)) err("permissions", "type", "permissions must be an object");
  const permissions = {
    browser: strings("permissions.browser", pe.browser, FEATURE, "a Permissions Policy feature name"),
    popups: bool("permissions.popups", pe.popups, true),
    downloads: bool("permissions.downloads", pe.downloads, true),
    forms: bool("permissions.forms", pe.forms, true),
    modals: bool("permissions.modals", pe.modals, true),
  };

  // storage
  const st = isObj(m.storage) ? m.storage : {};
  if (m.storage !== undefined && !isObj(m.storage)) err("storage", "type", "storage must be an object");
  const shared: { name: string; access: "r" | "rw" }[] = [];
  if (st.shared !== undefined) {
    if (!Array.isArray(st.shared)) err("storage.shared", "type", "storage.shared must be an array");
    else st.shared.forEach((s: unknown, i: number) => {
      const p = "storage.shared." + i;
      if (!isObj(s) || typeof s.name !== "string") { err(p, "type", "a shared domain is { name, access }"); return; }
      if (!SHARED_NAME.test(s.name)) { err(p + ".name", "shared-name", 'shared domain names are "<namespace>/<name>", such as "acme.crm/contacts"'); return; }
      const access = oneOf(p + ".access", s.access, ["r", "rw"] as const, "r");
      shared.push({ name: s.name, access });
    });
  }
  let quota: number | undefined;
  if (st.quota !== undefined) {
    const q = typeof st.quota === "string" || typeof st.quota === "number" ? parseSize(st.quota) : null;
    if (q === null) err("storage.quota", "size", 'storage.quota is a size such as "200MB"');
    else quota = q;
  }

  // exports / uses / wakeOn
  const methodsEvents = (key: "exports" | "uses") => {
    const o = (m as Record<string, unknown>)[key];
    if (o !== undefined && !isObj(o)) err(key, "type", key + " must be { methods, events }");
    const oo = isObj(o) ? o : {};
    const re = key === "uses" ? USE_PATTERN : NAME;
    const out = { methods: strings(key + ".methods", oo.methods, re, "a method name"), events: strings(key + ".events", oo.events, re, "an event name") };
    if (key === "exports") {
      for (const n of [...out.methods, ...out.events]) if (/^graft(\.|$)/i.test(n)) err(key, "reserved", '"' + n + '" is in the reserved graft namespace');
    }
    return out;
  };
  const exports = methodsEvents("exports");
  const uses = methodsEvents("uses");
  const wakeOn = strings("wakeOn", m.wakeOn, NAME, "a method or event name");

  // diagnostics
  let diagnostics = { errors: true, console: false, early: false };
  if (typeof m.diagnostics === "boolean") diagnostics = { errors: m.diagnostics, console: false, early: false };
  else if (isObj(m.diagnostics)) {
    diagnostics = {
      errors: bool("diagnostics.errors", m.diagnostics.errors, true),
      console: bool("diagnostics.console", m.diagnostics.console, false),
      early: bool("diagnostics.early", m.diagnostics.early, false),
    };
  } else if (m.diagnostics !== undefined) err("diagnostics", "type", "diagnostics is true, false or { errors, console, early }");

  const inst = isObj(m.instances) ? m.instances : {};
  const req = isObj(m.requires) ? m.requires : {};
  const graftRange = str("requires.graft", req.graft);

  // routing: only whether the app can be bound; the host decides the rest when it binds it.
  if (m.routing !== undefined && !isObj(m.routing)) err("routing", "type", "routing must be an object");
  const rt = isObj(m.routing) ? m.routing : {};
  for (const k of Object.keys(rt)) {
    if (!ROUTING_KNOWN.has(k)) {
      warn("routing." + k, "unknown-field", 'Unknown field "routing.' + k + '" is ignored',
        k === "scope" || k === "search" || k === "hash" ? "The host sets " + k + " when it binds the app" : undefined);
    }
  }
  const bindable = bool("routing.bindable", rt.bindable, false);

  // extensions: metadata of the platforms a host is part of, kept as given; Graft does not read it.
  if (m.extensions !== undefined && !isObj(m.extensions)) err("extensions", "type", "extensions must be an object of namespaces");
  const extensions: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(isObj(m.extensions) ? m.extensions : {})) {
    if (k.length > 128 || !EXTENSION_KEY.test(k)) {
      err("extensions." + k, "extension-name", "extensions." + k + ": a namespace is a lowercase name or reverse domain name",
        "Use the platform's name, such as \"bizsnap\" or \"com.acme.portal\"");
    } else extensions[k] = val;
  }

  if (issues.some((i) => i.severity === "error")) return { ok: false, issues };

  const extra: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(m)) if (!KNOWN.has(k)) extra[k] = val;

  const manifest: ResolvedManifest = {
    graft: 1,
    id: m.id,
    version: m.version,
    name: name ?? m.id,
    ...(description !== undefined ? { description } : {}),
    ...(icon !== undefined ? { icon } : {}),
    entry,
    routes: { mode, fallback, exclude, cleanUrls, trailingSlash, ...(notFound ? { notFound } : {}), rewrites },
    headers,
    csp,
    permissions,
    storage: { shared, ...(quota !== undefined ? { quota } : {}) },
    exports,
    uses,
    activation: oneOf("activation", m.activation, ["on-open", "on-demand"] as const, "on-open"),
    wakeOn,
    preload: bool("preload", m.preload, false),
    diagnostics,
    instances: { multiple: bool("instances.multiple", inst.multiple, true) },
    isolation: oneOf("isolation", m.isolation, ["app", "instance"] as const, "app"),
    update: oneOf("update", m.update, ["reload", "prompt", "next-launch"] as const, "prompt"),
    requires: { ...(graftRange ? { graft: graftRange } : {}), crossOriginIsolated: bool("requires.crossOriginIsolated", req.crossOriginIsolated, false) },
    routing: { bindable },
    extensions,
    extra,
  };
  if (issues.some((i) => i.severity === "error")) return { ok: false, issues };
  return { ok: true, manifest, issues };
}
