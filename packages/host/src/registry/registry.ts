import { GraftError, draftAppId, parseDerivedAppId } from "@graftweb/protocol";
import type { ManifestIssue, PackageIndex, PackageProvenance, ResolvedManifest } from "@graftweb/protocol";
import { canonicalJSON, sha256Hex } from "@graftweb/pack/hash";
import type { ImportOptions, PackageLimits, PackageSource } from "@graftweb/pack";
import type { ContentStore } from "./store.js";

/** Reading and writing packages (ZIP, manifest validation) loads when an app is installed, validated or exported. */
const unpacker = () => import("@graftweb/pack");

/** What a host granted of what an app's manifest asks for (docs/design/01 §2.4); loads read only this. */
export interface Grant {
  browser: string[];
  popups: boolean;
  downloads: boolean;
  forms: boolean;
  modals: boolean;
  csp: Record<string, string[]>;
  shared: { name: string; access: "r" | "rw" }[];
  exports: { methods: string[]; events: string[] };
  crossOriginIsolated: boolean;
}

/** The grant that gives an app everything its manifest asks for. */
export function requestedGrant(m: ResolvedManifest): Grant {
  return {
    browser: [...m.permissions.browser],
    popups: m.permissions.popups,
    downloads: m.permissions.downloads,
    forms: m.permissions.forms,
    modals: m.permissions.modals,
    csp: structuredClone(m.csp),
    shared: m.storage.shared.map((s) => ({ ...s })),
    exports: { methods: [...m.exports.methods], events: [...m.exports.events] },
    crossOriginIsolated: m.requires.crossOriginIsolated,
  };
}

/** A grant from outside (the host's decision, setGrant): its shape is checked, so that loads can rely on it. */
export function checkGrant(g: unknown, what = "grant"): Grant {
  const fail = (field: string, want: string): never => {
    throw new TypeError(what + "." + field + " must be " + want);
  };
  if (typeof g !== "object" || g === null) throw new TypeError(what + " must be an object");
  const o = g as Record<string, unknown>;
  const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
  if (!strings(o.browser)) fail("browser", "a list of strings");
  for (const k of ["popups", "downloads", "forms", "modals", "crossOriginIsolated"]) if (typeof o[k] !== "boolean") fail(k, "a boolean");
  if (typeof o.csp !== "object" || o.csp === null || Array.isArray(o.csp) || !Object.values(o.csp).every(strings)) fail("csp", "an object of lists of strings");
  if (!Array.isArray(o.shared) || !o.shared.every((x) => typeof x === "object" && x !== null && typeof x.name === "string" && (x.access === "r" || x.access === "rw"))) fail("shared", 'a list of { name, access: "r" | "rw" }');
  const ex = o.exports as Record<string, unknown> | null | undefined;
  if (typeof ex !== "object" || ex === null || !strings(ex.methods) || !strings(ex.events)) fail("exports", "{ methods: string[], events: string[] }");
  return g as Grant;
}

export interface InstalledVersion {
  version: string;
  contentHash: string;
  installedAt: number;
  size: number;
  active: boolean;
}

export interface InstalledApp {
  appId: string;
  name: string;
  activeVersion: string;
  manifest: ResolvedManifest;
  contentHash: string;
  installedAt: number;
  size: number;
  /** For a derived draft id: the app it is a draft of. */
  draftOf?: string;
}

export interface InstallOptions {
  /** Make it the active version (default true). */
  activate?: boolean;
  /** Versions to keep besides the active one (default 3). */
  keepVersions?: number;
  grant?: Partial<Grant>;
  provenance?: PackageProvenance;
  /** Install as a new derived draft id "<id>--draft-<n>" (docs/design/01 §3.2). */
  draft?: boolean;
  /**
   * The package this must be: a different one fails with E_PACKAGE_MISMATCH and nothing is written. When the
   * contentHash is installed already, the source is not read at all (no download).
   */
  expect?: InstallExpectation;
}

/** What a package to install must be (InstallOptions.expect). */
export interface InstallExpectation {
  /** The package's content hash (PackageIndex.contentHash, InstalledApp.contentHash). */
  contentHash: string;
  appId?: string;
  version?: string;
}

export type ValidationResult = { ok: boolean; issues: ManifestIssue[] };

export type RegistryEvent = "installed" | "updated" | "uninstalled";

export interface Registry {
  install(source: PackageSource, opts?: InstallOptions): Promise<InstalledApp>;
  /** Whether a package with this content hash is installed (as a version of any app). */
  has(contentHash: string): Promise<boolean>;
  /** Install a draft's package as a version of its base app; deleteDraft uninstalls the draft id afterwards. */
  publish(draftId: string, opts?: { activate?: boolean; keepVersions?: number; deleteDraft?: boolean }): Promise<InstalledApp>;
  validate(source: PackageSource): Promise<ValidationResult>;
  list(): Promise<InstalledApp[]>;
  get(appId: string): Promise<InstalledApp | undefined>;
  versions(appId: string): Promise<InstalledVersion[]>;
  setActiveVersion(appId: string, version: string): Promise<void>;
  uninstall(appId: string): Promise<void>;
  export(appId: string, version?: string): Promise<Blob>;
  index(appId: string, version?: string): Promise<PackageIndex>;
  blob(hash: string): Promise<Blob>;
  grant(appId: string): Promise<Grant>;
  /** Replace an app's grant; frames made from now on use it. */
  setGrant(appId: string, grant: Grant): Promise<void>;
  on(type: RegistryEvent, fn: (e: RegistryChange) => void): () => void;
}

export interface RegistryChange {
  appId: string;
  /** The version installed or activated. */
  version?: string;
  /** Set when the active version changed: the one before. */
  previousVersion?: string;
}

export interface RegistryOptions {
  store: ContentStore;
  /**
   * Decides what to grant of a manifest's requests, at every install and publish; previous is the app's grant until
   * then. The install's grant option overrides fields of the result. Default: everything requested.
   */
  decide?: (manifest: ResolvedManifest, previous: Grant | undefined) => Grant | Promise<Grant>;
  limits?: Partial<PackageLimits>;
  now?: () => number;
}

type StoredVersion = Omit<InstalledVersion, "active">;
interface AppRecord {
  active: string | null;
  versions: Record<string, StoredVersion>;
  grant: Grant;
  draftOf?: string;
}
interface RegistryData {
  apps: Record<string, AppRecord>;
  drafts: Record<string, number>;
}

const KEY = "registry";
const indexKey = (h: string) => "index/" + h;

/** Runs fn alone across this page (a queue) and other tabs of the host origin (a Web Lock where there is one). */
function serializer(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  return <T>(fn: () => Promise<T>) => {
    const run = () => (locks ? (locks.request("graft:registry", fn) as Promise<T>) : fn());
    const p = tail.then(run, run);
    tail = p.catch(() => undefined);
    return p;
  };
}

function checkExpectation(e: unknown): InstallExpectation {
  if (typeof e !== "object" || e === null) throw new TypeError("install: expect must be an object");
  const o = e as Record<string, unknown>;
  if (typeof o.contentHash !== "string" || !/^[0-9a-f]{64}$/.test(o.contentHash)) throw new TypeError("install: expect.contentHash must be a package's content hash (64 lowercase hex digits)");
  for (const k of ["appId", "version"]) if (o[k] !== undefined && typeof o[k] !== "string") throw new TypeError("install: expect." + k + " must be a string");
  return o as unknown as InstallExpectation;
}

/** E_PACKAGE_MISMATCH unless the package is the one expected. */
function assertExpected(index: PackageIndex, e: InstallExpectation): void {
  const actual = { contentHash: index.contentHash, appId: index.appId, version: index.version };
  const wrong = (["contentHash", "appId", "version"] as const).filter((k) => e[k] !== undefined && e[k] !== actual[k]);
  if (wrong.length === 0) return;
  throw new GraftError("E_PACKAGE_MISMATCH", "the package is not the one expected: " + wrong.map((k) => k + " " + actual[k] + " instead of " + e[k]).join(", "), {
    detail: { expected: { ...e }, actual },
  });
}

/** The installed apps and their packages (docs/design/01 §8.1). Packages live content-addressed in the store. */
export function createRegistry(opts: RegistryOptions): Registry {
  const { store } = opts;
  const now = opts.now ?? Date.now;
  const exclusive = serializer();
  const listeners = new Map<RegistryEvent, Set<(a: RegistryChange) => void>>();
  const emit = (t: RegistryEvent, a: RegistryChange) => listeners.get(t)?.forEach((fn) => { try { fn(a); } catch { /* listener errors are theirs */ } });

  const load = async (): Promise<RegistryData> => (await store.getJSON<RegistryData>(KEY)) ?? { apps: {}, drafts: {} };
  const save = (d: RegistryData) => store.setJSON(KEY, d);
  const record = (d: RegistryData, appId: string): AppRecord => {
    const r = d.apps[appId];
    if (!r) throw new GraftError("E_NOT_FOUND_APP", "app " + appId + " is not installed");
    return r;
  };
  const readIndex = async (h: string): Promise<PackageIndex> => {
    const i = await store.getJSON<PackageIndex>(indexKey(h));
    if (!i) throw new GraftError("E_PACKAGE_INVALID", "package index " + h + " is missing from the store");
    return i;
  };
  const describe = async (appId: string, r: AppRecord): Promise<InstalledApp | undefined> => {
    if (!r.active) return undefined;
    const v = r.versions[r.active]!;
    const i = await readIndex(v.contentHash);
    return {
      appId, name: i.manifest.name, activeVersion: v.version, manifest: i.manifest, contentHash: v.contentHash,
      installedAt: v.installedAt, size: v.size, ...(r.draftOf ? { draftOf: r.draftOf } : {}),
    };
  };

  const prepare = async (source: PackageSource, o: ImportOptions) => {
    const r = await (await unpacker()).importPackage(source, { ...o, ...(opts.limits ? { limits: opts.limits } : {}) });
    if (!r.ok) {
      const manifestIssue = r.issues.some((i) => i.severity === "error" && i.path.startsWith("graft.json"));
      throw new GraftError(manifestIssue ? "E_MANIFEST_INVALID" : "E_PACKAGE_INVALID", r.issues.find((i) => i.severity === "error")?.message ?? "invalid package", { detail: { issues: r.issues } });
    }
    return r;
  };

  /** Blobs no remaining index refers to, among those the removed ones did. */
  const collect = async (d: RegistryData, removed: string[]) => {
    if (removed.length === 0) return;
    const live = new Set<string>();
    for (const r of Object.values(d.apps)) for (const v of Object.values(r.versions)) live.add(v.contentHash);
    const gone = removed.filter((h) => !live.has(h));
    if (gone.length === 0) return;
    const keep = new Set<string>();
    for (const h of live) for (const f of Object.values((await readIndex(h)).files)) keep.add(f.h);
    const drop = new Set<string>();
    for (const h of gone) {
      const i = await store.getJSON<PackageIndex>(indexKey(h));
      if (i) for (const f of Object.values(i.files)) if (!keep.has(f.h)) drop.add(f.h);
      await store.setJSON(indexKey(h), null);
    }
    if (drop.size) await store.delete([...drop]);
  };

  const prune = (r: AppRecord, keep: number): string[] => {
    const old = Object.values(r.versions).filter((v) => v.version !== r.active).sort((a, b) => b.installedAt - a.installedAt);
    const removed: string[] = [];
    for (const v of old.slice(keep)) { delete r.versions[v.version]; removed.push(v.contentHash); }
    return removed;
  };

  const add = async (appId: string, index: PackageIndex, blobs: Map<string, Uint8Array>, o: InstallOptions & { draftOf?: string }, d: RegistryData) => {
    const present = await store.has([...blobs.keys()]);
    let i = 0;
    for (const [h, b] of blobs) if (!present[i++]) await store.put(b, { sha256: h });
    await store.setJSON(indexKey(index.contentHash), index);
    const prev = d.apps[appId];
    const prevActive = prev?.active ?? undefined;
    const decided = opts.decide ? checkGrant(await opts.decide(index.manifest, prev?.grant && structuredClone(prev.grant)), "the decided grant") : requestedGrant(index.manifest);
    const grant: Grant = checkGrant({ ...decided, ...o.grant });
    const rec: AppRecord = prev ?? { active: null, versions: {}, grant, ...(o.draftOf ? { draftOf: o.draftOf } : {}) };
    rec.grant = grant;
    const replaced = rec.versions[index.version]?.contentHash;
    const size = Object.values(index.files).reduce((n, f) => n + f.s, 0);
    rec.versions[index.version] = { version: index.version, contentHash: index.contentHash, installedAt: now(), size };
    if (o.activate !== false || !rec.active) rec.active = index.version;
    const removed = prune(rec, o.keepVersions ?? 3);
    if (replaced && replaced !== index.contentHash) removed.push(replaced);
    d.apps[appId] = rec;
    await save(d);
    await collect(d, removed);
    const changed = prevActive !== undefined && prevActive !== rec.active;
    emit(prev ? "updated" : "installed", { appId, version: index.version, ...(changed ? { previousVersion: prevActive } : {}) });
    return (await describe(appId, rec))!;
  };

  /** The stored index of an installed package: one an app's version refers to. */
  const installed = async (d: RegistryData, contentHash: string): Promise<PackageIndex | undefined> => {
    const i = await store.getJSON<PackageIndex>(indexKey(contentHash));
    return i && d.apps[i.appId]?.versions[i.version]?.contentHash === contentHash ? i : undefined;
  };

  const reg: Registry = {
    install: (source, o = {}) => exclusive(async () => {
      const expected = o.expect === undefined ? undefined : checkExpectation(o.expect);
      const d = await load();
      if (o.draft) {
        const probe = await prepare(source, o.provenance ? { provenance: o.provenance } : {});
        if (expected) assertExpected(probe.index, expected);
        const base = probe.index.manifest.id;
        const n = (d.drafts[base] ?? 0) + 1;
        d.drafts[base] = n;
        const id = draftAppId(base, n);
        const r = await prepare(source, { appId: id, ...(o.provenance ? { provenance: o.provenance } : {}) });
        return add(id, r.index, r.blobs, { ...o, draftOf: base }, d);
      }
      if (expected) {
        // Known content: no need to read the source. The version becomes active as an install would make it.
        const known = await installed(d, expected.contentHash);
        if (known) {
          assertExpected(known, expected);
          const rec = d.apps[known.appId]!;
          if (rec.active === known.version || o.activate === false) return (await describe(known.appId, rec))!;
          return add(known.appId, known, new Map(), o, d);
        }
      }
      const r = await prepare(source, o.provenance ? { provenance: o.provenance } : {});
      if (expected) assertExpected(r.index, expected);
      return add(r.index.appId, r.index, r.blobs, o, d);
    }),

    async has(contentHash) {
      return typeof contentHash === "string" && (await installed(await load(), contentHash)) !== undefined;
    },

    publish: (draftId, o = {}) => exclusive(async () => {
      const parsed = parseDerivedAppId(draftId);
      if (!parsed) throw new GraftError("E_NOT_FOUND_APP", draftId + " is not a draft id");
      const d = await load();
      const r = record(d, draftId);
      const di = await readIndex(r.versions[r.active!]!.contentHash);
      const hashed = { format: di.format, appId: parsed.base, version: di.version, manifest: di.manifest, files: di.files };
      const contentHash = await sha256Hex(new TextEncoder().encode(canonicalJSON(hashed)));
      const index: PackageIndex = {
        ...hashed, contentHash, createdAt: new Date(now()).toISOString(), ...(di.provenance ? { provenance: di.provenance } : {}),
      };
      const app = await add(parsed.base, index, new Map(), o, d);
      if (o.deleteDraft) {
        const d2 = await load();
        const dr = d2.apps[draftId];
        if (dr) {
          const removed = Object.values(dr.versions).map((v) => v.contentHash);
          delete d2.apps[draftId];
          await save(d2);
          await collect(d2, removed);
          emit("uninstalled", { appId: draftId });
        }
      }
      return app;
    }),

    async validate(source) {
      const r = await (await unpacker()).importPackage(source, opts.limits ? { limits: opts.limits } : {});
      return { ok: r.ok, issues: r.issues };
    },

    async list() {
      const d = await load();
      const out: InstalledApp[] = [];
      for (const [id, r] of Object.entries(d.apps)) { const a = await describe(id, r); if (a) out.push(a); }
      return out;
    },
    async get(appId) {
      const r = (await load()).apps[appId];
      return r ? describe(appId, r) : undefined;
    },
    async versions(appId) {
      const r = record(await load(), appId);
      return Object.values(r.versions).sort((a, b) => a.installedAt - b.installedAt).map((v) => ({ ...v, active: v.version === r.active }));
    },
    setActiveVersion: (appId, version) => exclusive(async () => {
      const d = await load();
      const r = record(d, appId);
      if (!r.versions[version]) throw new GraftError("E_NOT_FOUND_APP", appId + " has no version " + version);
      const previousVersion = r.active ?? undefined;
      r.active = version;
      await save(d);
      emit("updated", { appId, version, ...(previousVersion ? { previousVersion } : {}) });
    }),
    uninstall: (appId) => exclusive(async () => {
      const d = await load();
      const r = record(d, appId);
      const removed = Object.values(r.versions).map((v) => v.contentHash);
      delete d.apps[appId];
      await save(d);
      await collect(d, removed);
      emit("uninstalled", { appId });
    }),
    async export(appId, version) {
      const i = await reg.index(appId, version);
      const files = [];
      for (const [p, f] of Object.entries(i.files)) files.push({ name: p.slice(1), data: new Uint8Array(await (await reg.blob(f.h)).arrayBuffer()) });
      return new Blob([(await (await unpacker()).writeZip(files)) as BlobPart], { type: "application/zip" });
    },
    async index(appId, version) {
      const r = record(await load(), appId);
      const v = r.versions[version ?? r.active ?? ""];
      if (!v) throw new GraftError("E_NOT_FOUND_APP", appId + " has no version " + (version ?? "active"));
      return readIndex(v.contentHash);
    },
    async blob(hash) {
      const b = await store.get(hash);
      if (!b) throw new GraftError("E_PACKAGE_INVALID", "file " + hash + " is missing from the package store");
      return b;
    },
    async grant(appId) { return structuredClone(record(await load(), appId).grant); },
    setGrant: (appId, grant) => exclusive(async () => {
      const checked = structuredClone(checkGrant(grant));
      const d = await load();
      record(d, appId).grant = checked;
      await save(d);
    }),
    on(type, fn) {
      let s = listeners.get(type);
      if (!s) listeners.set(type, (s = new Set()));
      s.add(fn);
      return () => s!.delete(fn);
    },
  };
  return reg;
}
