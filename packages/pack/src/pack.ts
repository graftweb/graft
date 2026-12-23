/**
 * Building and checking packages: the same import a host runs on install
 * (docs/design/01 §2.1–2.3), then the normalized files written as a ZIP.
 */
import { MANIFEST_FILE, type ManifestIssue, type PackageIndex } from "@graftweb/protocol";
import { importPackage, type ImportOptions, type PackageSource } from "./import.js";
import { writeZip } from "./zip.js";

export type FileMap = Record<string, string | Uint8Array | ArrayBuffer | Blob>;

export interface PackOptions extends Pick<ImportOptions, "limits" | "now"> {
  /** Use this manifest instead of (or in the absence of) the files' graft.json. */
  manifest?: Record<string, unknown>;
  /** Deflate entries that get smaller (default true). */
  compress?: boolean;
}

export type PackResult =
  | { ok: true; bytes: Uint8Array; index: PackageIndex; issues: ManifestIssue[] }
  | { ok: false; issues: ManifestIssue[] };

export type CheckResult = { ok: true; index: PackageIndex; issues: ManifestIssue[] } | { ok: false; issues: ManifestIssue[] };

/** Check a package source (a .graft, a file map, a directory handle) without storing anything. */
export async function checkPackage(source: PackageSource, options: Pick<ImportOptions, "limits"> = {}): Promise<CheckResult> {
  const r = await importPackage(source, options);
  return r.ok ? { ok: true, index: r.index, issues: r.issues } : { ok: false, issues: r.issues };
}

/** Check a file map and write it as a .graft. Files are stored under their normalized paths. */
export async function packFiles(files: FileMap, options: PackOptions = {}): Promise<PackResult> {
  const input: FileMap = { ...files };
  if (options.manifest) {
    for (const k of Object.keys(input)) if (("/" + k.replace(/^\/+/, "")) === MANIFEST_FILE) delete input[k];
    input[MANIFEST_FILE.slice(1)] = JSON.stringify(options.manifest, null, 2) + "\n";
  }
  const importOptions: ImportOptions = {};
  if (options.limits) importOptions.limits = options.limits;
  if (options.now) importOptions.now = options.now;
  const r = await importPackage({ files: input }, importOptions);
  if (!r.ok) return { ok: false, issues: r.issues };
  const entries = Object.entries(r.index.files).map(([path, f]) => ({ name: path.slice(1), data: r.blobs.get(f.h)! }));
  const bytes = await writeZip(entries, { compress: options.compress ?? true });
  return { ok: true, bytes, index: r.index, issues: r.issues };
}

/** One line per issue: "error graft.json:routes.fallback [code] message (hint)". */
export function formatIssues(issues: readonly ManifestIssue[]): string {
  return issues
    .map((i) => `${i.severity.padEnd(7)} ${i.path || "(package)"} [${i.code}] ${i.message}${i.hint ? ` — ${i.hint}` : ""}`)
    .join("\n");
}
