/** Finding, generating and checking the app's graft.json. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MANIFEST_SCHEMA_URL, type ManifestIssue } from "@graftweb/protocol";
import { validateManifest } from "@graftweb/protocol/manifest";

export interface ResolvedAppManifest {
  manifest: Record<string, unknown>;
  /** Where graft.json was read from, if it exists. */
  file?: string;
  issues: ManifestIssue[];
  ok: boolean;
}

/** An appId from a package name: "@acme/crm-app" → "acme.crm-app". */
export function appIdFromPackageName(name: string): string {
  const id = name
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/\//g, ".")
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return id.length >= 3 ? id : `app.${id || "unnamed"}`;
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export function resolveManifest(root: string, publicDir: string | false, overrides: Record<string, unknown> = {}): ResolvedAppManifest {
  const candidates = [publicDir ? join(publicDir, "graft.json") : undefined, join(root, "graft.json")].filter((f): f is string => !!f);
  const file = candidates.find((f) => existsSync(f));
  let manifest: Record<string, unknown>;
  const issues: ManifestIssue[] = [];
  if (file) {
    const read = readJson(file);
    if (!read) {
      return { manifest: {}, file, issues: [{ severity: "error", path: "graft.json", code: "json", message: `${file} is not valid JSON` }], ok: false };
    }
    manifest = read;
  } else {
    const pkg = readJson(join(root, "package.json")) ?? {};
    manifest = {
      $schema: MANIFEST_SCHEMA_URL,
      graft: 1,
      id: appIdFromPackageName(typeof pkg.name === "string" ? pkg.name : "app"),
      version: typeof pkg.version === "string" ? pkg.version : "0.0.0",
      name: typeof pkg.name === "string" ? pkg.name : "App",
    };
  }
  manifest = { ...manifest, ...overrides };
  const v = validateManifest(manifest);
  issues.push(...v.issues.map((i) => ({ ...i, path: i.path ? "graft.json:" + i.path : "graft.json" })));
  const out: ResolvedAppManifest = { manifest, issues, ok: v.ok };
  if (file) out.file = file;
  return out;
}
