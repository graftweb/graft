/**
 * graft.json: how a host and the runtime origin treat an app (docs/design/01 §2.4).
 * Everything but graft, id and version may be left out.
 */
export interface GraftManifest {
  $schema?: string;
  graft: 1;
  id: string;
  version: string;
  name?: string;
  description?: string;
  icon?: string;
  entry?: string;
  routes?: ManifestRoutes;
  headers?: HeaderRule[];
  csp?: Record<string, string[]>;
  permissions?: ManifestPermissions;
  storage?: ManifestStorage;
  exports?: { methods?: string[]; events?: string[] };
  uses?: { methods?: string[]; events?: string[] };
  activation?: "on-open" | "on-demand";
  wakeOn?: string[];
  preload?: boolean;
  diagnostics?: boolean | { errors?: boolean; console?: boolean; early?: boolean };
  instances?: { multiple?: boolean };
  isolation?: "app" | "instance";
  update?: "reload" | "prompt" | "next-launch";
  requires?: { graft?: string; crossOriginIsolated?: boolean };
  routing?: ManifestRouting;
  /**
   * Metadata for the platforms a host is part of, by namespace (a platform's name or reverse domain name, such as
   * "bizsnap" or "com.acme.portal"): kept as given, never reported as unknown, and not read by Graft.
   */
  extensions?: Record<string, unknown>;
  [unknown: string]: unknown;
}

/**
 * Route binding (docs/design/07): whether the app can be bound to a host URL. Whether, where and how it is bound
 * (a path or a query parameter, scope, search and hash) is the host's choice.
 */
export interface ManifestRouting {
  /** The runtime origin inserts the history shim into the app's HTML documents. Default false. */
  bindable?: boolean;
}

export interface ManifestRoutes {
  mode?: "spa" | "static";
  fallback?: string;
  exclude?: string[];
  cleanUrls?: boolean;
  trailingSlash?: "auto" | "always" | "never";
  notFound?: string;
  rewrites?: { source: string; destination: string }[];
}

export interface HeaderRule {
  source: string;
  headers: Record<string, string>;
}

export interface ManifestPermissions {
  browser?: string[];
  popups?: boolean;
  downloads?: boolean;
  forms?: boolean;
  modals?: boolean;
}

export interface ManifestStorage {
  shared?: { name: string; access: "r" | "rw" }[];
  quota?: string | number;
}

/** A manifest after validation: every field has its value, routes and header rules are compiled. */
export interface ResolvedManifest {
  graft: 1;
  id: string;
  version: string;
  name: string;
  description?: string;
  icon?: string;
  entry: string;
  routes: CompiledRoutes;
  headers: CompiledHeaderRule[];
  csp: Record<string, string[]>;
  permissions: Required<ManifestPermissions>;
  storage: { shared: { name: string; access: "r" | "rw" }[]; quota?: number };
  exports: { methods: string[]; events: string[] };
  uses: { methods: string[]; events: string[] };
  activation: "on-open" | "on-demand";
  wakeOn: string[];
  preload: boolean;
  diagnostics: { errors: boolean; console: boolean; early: boolean };
  instances: { multiple: boolean };
  isolation: "app" | "instance";
  update: "reload" | "prompt" | "next-launch";
  requires: { graft?: string; crossOriginIsolated: boolean };
  routing: Required<ManifestRouting>;
  /** The manifest's extensions, by namespace, as given; {} without any. */
  extensions: Record<string, unknown>;
  /** Fields this version of Graft does not know, kept as given. */
  extra: Record<string, unknown>;
}

/** Routing rules in a form the service worker runs without compiling anything (JSON-serializable). */
export interface CompiledRoutes {
  mode: "spa" | "static";
  fallback: string;
  /** Regular expression sources, matched against the whole path. */
  exclude: string[];
  cleanUrls: boolean;
  trailingSlash: "auto" | "always" | "never";
  notFound?: string;
  rewrites: CompiledRewrite[];
}

export interface CompiledRewrite {
  /** Regular expression source with named groups. */
  source: string;
  /** Destination with :name placeholders. */
  destination: string;
}

export interface CompiledHeaderRule {
  source: string;
  headers: Record<string, string>;
}

export interface ManifestIssue {
  severity: "error" | "warning";
  /** JSON pointer-like path of the field, such as "routes.fallback". */
  path: string;
  code: string;
  message: string;
  hint?: string;
}

/** A content hash: SHA-256 as 64 lowercase hex digits. */
export type Hash = string;

/** A file of an installed package. */
export interface FileEntry {
  /** Content hash. */
  h: Hash;
  /** Size in bytes. */
  s: number;
  /** Content-Type, decided once at import. */
  t: string;
}

/** Where a package came from, for audit. */
export interface PackageProvenance {
  via: "upload" | "url" | "build" | "app";
  ref?: string;
  /** Who installed it: { kind: "host" } or { kind: "app", appId, instanceId } (appendix §3). */
  by?: { kind: "host" } | { kind: "app"; appId: string; instanceId: string };
}

/** An installed package in canonical, content-addressed form (docs/design/01 §2.3). */
export interface PackageIndex {
  format: 1;
  appId: string;
  version: string;
  /** SHA-256 of the canonical JSON of this object without contentHash and signature. */
  contentHash: Hash;
  manifest: ResolvedManifest;
  /** Normalized path → file. */
  files: Record<string, FileEntry>;
  createdAt: string;
  provenance?: PackageProvenance;
  signature?: { alg: "Ed25519"; publicKey: string; value: string };
}
