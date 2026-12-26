import { MANIFEST_FILE } from "@graftweb/protocol";
import { compiledPatternProblem, PATTERN_LIMITS, validateManifest } from "@graftweb/protocol/manifest";
import type { FileEntry, Hash, ManifestIssue, PackageIndex, PackageProvenance, ResolvedManifest } from "@graftweb/protocol";
import { canonicalJSON, sha256Hex } from "./hash.js";
import { contentTypeOf } from "./mime.js";
import { normalizePackagePath } from "./path.js";
import { readZipDirectory, readZipEntry, ZipError } from "./zip.js";

/** What a package can be installed from (docs/design/04 §SDK.3.3). */
export type PackageSource =
  | ArrayBuffer
  | Uint8Array
  | Blob
  | { files: Record<string, string | Uint8Array | ArrayBuffer | Blob> }
  | { url: string }
  | { directory: FileSystemDirectoryHandle };

export interface PackageLimits {
  maxFiles: number;
  maxFileSize: number;
  maxTotalSize: number;
  maxManifestSize: number;
}

/** Defaults of docs/design/01 §2.2. */
export const DEFAULT_LIMITS: PackageLimits = {
  maxFiles: 20_000,
  maxFileSize: 256 * 1024 ** 2,
  maxTotalSize: 512 * 1024 ** 2,
  maxManifestSize: 256 * 1024,
};

export interface ImportOptions {
  limits?: Partial<PackageLimits>;
  provenance?: PackageProvenance;
  /** Install under another id (a derived draft id); the manifest keeps its own. */
  appId?: string;
  now?: () => Date;
}

export type ImportResult =
  | { ok: true; index: PackageIndex; blobs: Map<Hash, Uint8Array>; issues: ManifestIssue[] }
  | { ok: false; issues: ManifestIssue[] };

type Reader = () => Promise<Uint8Array>;

const isBlob = (v: unknown): v is Blob => typeof Blob !== "undefined" && v instanceof Blob;
const bytesOf = async (v: string | Uint8Array | ArrayBuffer | Blob): Promise<Uint8Array> =>
  typeof v === "string" ? new TextEncoder().encode(v) : v instanceof Uint8Array ? v : isBlob(v) ? new Uint8Array(await v.arrayBuffer()) : new Uint8Array(v);

async function walk(dir: FileSystemDirectoryHandle, prefix: string, out: Map<string, Reader>): Promise<void> {
  const it = (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries();
  for await (const [name, h] of it) {
    if (h.kind === "directory") await walk(h as FileSystemDirectoryHandle, prefix + name + "/", out);
    else out.set(prefix + name, async () => new Uint8Array(await (await (h as FileSystemFileHandle).getFile()).arrayBuffer()));
  }
}

const err = (path: string, code: string, message: string): ManifestIssue => ({ severity: "error", path, code, message });

async function readers(source: PackageSource, limits: PackageLimits, issues: ManifestIssue[]): Promise<Map<string, Reader> | null> {
  const out = new Map<string, Reader>();
  let zipBytes: Uint8Array | null = null;
  if (source instanceof ArrayBuffer || source instanceof Uint8Array || isBlob(source)) zipBytes = await bytesOf(source);
  else if ("url" in source) {
    const res = await fetch(source.url);
    if (!res.ok) { issues.push(err("", "fetch", "GET " + source.url + " answered " + res.status)); return null; }
    zipBytes = new Uint8Array(await res.arrayBuffer());
  } else if ("files" in source) {
    for (const [k, v] of Object.entries(source.files)) out.set(k, () => bytesOf(v));
  } else if ("directory" in source) {
    await walk(source.directory, "", out);
  }
  if (zipBytes) {
    if (zipBytes.length > limits.maxTotalSize * 2) { issues.push(err("", "package-too-large", "archive larger than allowed")); return null; }
    try {
      const bytes = zipBytes;
      const entries = readZipDirectory(bytes, { maxEntries: limits.maxFiles, maxFileSize: limits.maxFileSize, maxTotalSize: limits.maxTotalSize });
      for (const e of entries) out.set(e.name, () => readZipEntry(bytes, e));
    } catch (e) {
      if (e instanceof ZipError) { issues.push(err("", e.code, e.message)); return null; }
      throw e;
    }
  }
  return out;
}

/**
 * Turns a package source into its canonical, content-addressed form (docs/design/01 §2.1–2.3): normalized paths,
 * a validated manifest, SHA-256 of every file and the package's content hash. Nothing is stored.
 */
export async function importPackage(source: PackageSource, opts: ImportOptions = {}): Promise<ImportResult> {
  const limits = { ...DEFAULT_LIMITS, ...opts.limits };
  const issues: ManifestIssue[] = [];
  const raw = await readers(source, limits, issues);
  if (!raw) return { ok: false, issues };

  // Normalize; accept an archive whose files all sit in one folder that holds graft.json.
  const named = new Map<string, Reader>();
  for (const [name, r] of raw) {
    const n = normalizePackagePath(name);
    if (!n.ok) { issues.push(err(name, "path", n.reason)); continue; }
    if (named.has(n.path)) { issues.push(err(n.path, "duplicate", "two entries for one path")); continue; }
    named.set(n.path, r);
  }
  let files = named;
  if (!files.has(MANIFEST_FILE)) {
    const tops = new Set([...files.keys()].map((p) => p.split("/")[1]));
    const only = tops.size === 1 ? [...tops][0]! : null;
    if (only && files.has("/" + only + MANIFEST_FILE)) {
      files = new Map([...files].map(([p, r]) => [p.slice(only.length + 1), r]));
      issues.push({ severity: "warning", path: "", code: "nested", message: 'files were in the folder "' + only + '/"; it is taken as the package root' });
    }
  }
  if (files.size > limits.maxFiles) issues.push(err("", "too-many-files", "more than " + limits.maxFiles + " files"));
  const lower = new Map<string, string>();
  for (const p of files.keys()) {
    const l = p.toLowerCase();
    const other = lower.get(l);
    if (other) issues.push({ severity: "warning", path: p, code: "case", message: 'differs from "' + other + '" only in case' });
    else lower.set(l, p);
  }

  const mr = files.get(MANIFEST_FILE);
  if (!mr) {
    issues.push(err(MANIFEST_FILE, "missing-manifest", "the package has no graft.json at its root"));
    return { ok: false, issues };
  }
  let manifestJson: unknown;
  try {
    const mb = await mr();
    if (mb.length > limits.maxManifestSize) { issues.push(err(MANIFEST_FILE, "too-large", "graft.json is larger than " + limits.maxManifestSize + " bytes")); return { ok: false, issues }; }
    manifestJson = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(mb));
  } catch (e) {
    issues.push(err(MANIFEST_FILE, "json", "graft.json is not valid UTF-8 JSON: " + (e as Error).message));
    return { ok: false, issues };
  }
  const v = validateManifest(manifestJson, { files: files.keys() });
  issues.push(...v.issues.map((i) => ({ ...i, path: i.path ? "graft.json:" + i.path : "graft.json" })));
  if (!v.ok || issues.some((i) => i.severity === "error")) return { ok: false, issues };
  const manifest: ResolvedManifest = v.manifest;
  // The header rules are matched against every path below, on the host's thread: bound them here too, not only in
  // validateManifest, so that no compiled rule can make an install hang.
  const rules = [...manifest.headers.map((h) => h.source), ...manifest.routes.exclude, ...manifest.routes.rewrites.map((r) => r.source)];
  if (manifest.headers.length > PATTERN_LIMITS.rules || manifest.routes.exclude.length > PATTERN_LIMITS.rules || manifest.routes.rewrites.length > PATTERN_LIMITS.rules) {
    issues.push(err("graft.json", "pattern-limit", "more than " + PATTERN_LIMITS.rules + " rules in headers, routes.exclude or routes.rewrites"));
  }
  for (const src of rules) {
    const why = compiledPatternProblem(src);
    if (why) issues.push(err("graft.json", "pattern-limit", "a path pattern is " + why));
  }
  if (issues.some((i) => i.severity === "error")) return { ok: false, issues };

  const typeRules = manifest.headers
    .filter((h) => h.headers["content-type"])
    .map((h) => ({ re: new RegExp(h.source), type: h.headers["content-type"]! }));
  const entries: Record<string, FileEntry> = {};
  const blobs = new Map<Hash, Uint8Array>();
  let total = 0;
  for (const p of [...files.keys()].sort()) {
    let data: Uint8Array;
    try {
      data = await files.get(p)!();
    } catch (e) {
      issues.push(err(p, e instanceof ZipError ? e.code : "read", (e as Error).message));
      continue;
    }
    if (data.length > limits.maxFileSize) { issues.push(err(p, "file-too-large", "larger than " + limits.maxFileSize + " bytes")); continue; }
    total += data.length;
    if (total > limits.maxTotalSize) { issues.push(err("", "package-too-large", "package larger than " + limits.maxTotalSize + " bytes")); break; }
    const h = await sha256Hex(data);
    blobs.set(h, data);
    let t = contentTypeOf(p);
    for (const r of typeRules) if (r.re.test(p)) t = r.type;
    entries[p] = { h, s: data.length, t };
  }
  if (issues.some((i) => i.severity === "error")) return { ok: false, issues };

  const appId = opts.appId ?? manifest.id;
  const hashed = { format: 1 as const, appId, version: manifest.version, manifest, files: entries };
  const contentHash = await sha256Hex(new TextEncoder().encode(canonicalJSON(hashed)));
  const index: PackageIndex = {
    ...hashed,
    contentHash,
    createdAt: (opts.now?.() ?? new Date()).toISOString(),
    ...(opts.provenance ? { provenance: opts.provenance } : {}),
  };
  return { ok: true, index, blobs, issues };
}
