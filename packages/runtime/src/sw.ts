import { decodePathname, resolveRoute } from "@graftweb/protocol";
import { fileHeaders, parseRange } from "./serve.js";
import { BLOBS_CACHE, CLIENTS_DB, CURRENT_KEY, META_CACHE, PENDING_TTL_MS, blobKey, keysOf, packKey, pkgKey } from "./shared.js";
import type { PendingWrite, RuntimeFile, RuntimeIndex, SwRequest } from "./shared.js";

declare const self: ServiceWorkerGlobalScope;

// ---- client bindings (docs/design/01 §8.2), kept in IndexedDB so that a restarted worker keeps them ----

let dbp: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  return (dbp ??= new Promise((resolve, reject) => {
    const r = indexedDB.open(CLIENTS_DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("clients");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  }));
}
function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  return db().then((d) => new Promise<T | undefined>((resolve, reject) => {
    const t = d.transaction("clients", mode);
    const req = fn(t.objectStore("clients"));
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = () => reject(t.error);
  }));
}

/** clientId → contentHash, and when it was bound: a navigation's client is not listed by clients.matchAll until its document runs. */
const bindings = new Map<string, string>();
const boundAt = new Map<string, number>();
const BINDING_GRACE_MS = 60_000;
let bindingsLoaded: Promise<void> | null = null;
function loadBindings(): Promise<void> {
  return (bindingsLoaded ??= (async () => {
    try {
      const d = await db();
      await new Promise<void>((resolve) => {
        const t = d.transaction("clients", "readonly");
        const c = t.objectStore("clients").openCursor();
        c.onsuccess = () => {
          const cur = c.result;
          if (cur) { bindings.set(String(cur.key), String(cur.value)); cur.continue(); } else resolve();
        };
        c.onerror = () => resolve();
      });
    } catch { /* without IndexedDB, bindings live in memory only */ }
  })());
}
function bind(clientId: string, contentHash: string): void {
  if (!clientId) return;
  bindings.set(clientId, contentHash);
  boundAt.set(clientId, Date.now());
  tx("readwrite", (s) => void s.put(contentHash, clientId)).catch(() => undefined);
}

// ---- package indexes ----

let current: string | null | undefined;
const indexes = new Map<string, Promise<RuntimeIndex | null>>();
const packs = new Map<string, Promise<Blob | null>>();

async function readJSON<T>(key: string): Promise<T | null> {
  const r = await (await caches.open(META_CACHE)).match(key);
  return r ? ((await r.json()) as T) : null;
}
async function currentHash(): Promise<string | null> {
  if (current === undefined) current = (await readJSON<{ contentHash: string }>(CURRENT_KEY))?.contentHash ?? null;
  return current;
}
function index(h: string): Promise<RuntimeIndex | null> {
  let p = indexes.get(h);
  if (!p) {
    p = readJSON<RuntimeIndex>(pkgKey(h));
    indexes.set(h, p);
    p.then((v) => { if (!v) indexes.delete(h); }, () => indexes.delete(h));
  }
  return p;
}

/** A file's text, for the few responses the worker rewrites. WebKit cannot read a slice of a cached Blob in a worker's script, so this reads the bytes. */
async function bodyText(idx: RuntimeIndex, f: RuntimeFile): Promise<string | null> {
  const r = await (await caches.open(BLOBS_CACHE)).match(f.p === undefined ? blobKey(f.h) : packKey(idx.contentHash, f.p));
  if (!r) return null;
  const bytes = new Uint8Array(await r.arrayBuffer());
  return new TextDecoder().decode(f.p === undefined ? bytes : bytes.subarray(f.o!, f.o! + f.s));
}

async function body(idx: RuntimeIndex, f: RuntimeFile): Promise<Blob | null> {
  const blobs = await caches.open(BLOBS_CACHE);
  if (f.p === undefined) {
    const r = await blobs.match(blobKey(f.h));
    return r ? r.blob() : null;
  }
  const k = packKey(idx.contentHash, f.p);
  let p = packs.get(k);
  if (!p) {
    p = blobs.match(k).then((r) => (r ? r.blob() : null));
    packs.set(k, p);
    p.then((v) => { if (!v) packs.delete(k); }, () => packs.delete(k));
  }
  const pack = await p;
  return pack ? pack.slice(f.o!, f.o! + f.s) : null;
}

// ---- requests ----

const plain = (status: number, text: string, extra: Record<string, string> = {}) =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", ...extra } });

/** The loader page from the network: what a navigation gets while the origin has no package (self-healing, docs/design/01 §3.4). */
const loaderPage = () => fetch("/__graft/init", { cache: "no-store" });

async function respond(e: FetchEvent, url: URL): Promise<Response> {
  const req = e.request;
  const navigate = req.mode === "navigate";
  const starts = navigate || req.destination === "worker" || req.destination === "sharedworker";
  await loadBindings();
  let h: string | null;
  if (starts) {
    h = await currentHash();
    if (h && e.resultingClientId) bind(e.resultingClientId, h);
  } else {
    h = bindings.get(e.clientId) ?? (await currentHash());
  }
  const idx = h ? await index(h) : null;
  if (url.pathname === "/__graft/env.json") {
    return idx ? new Response(JSON.stringify(idx.env), { headers: { "content-type": "application/json", "cache-control": "no-store" } }) : plain(404, "no package");
  }
  if (!idx) return navigate ? loaderPage() : plain(503, "no package is installed on this origin");
  if (req.method !== "GET" && req.method !== "HEAD") return plain(405, "apps have no server", { allow: "GET, HEAD" });

  const path = decodePathname(url.pathname);
  if (path === null) return plain(400, "bad path");
  const r = resolveRoute(idx.routes, { has: (p) => p in idx.files }, path, navigate);
  if (r.kind === "redirect") return Response.redirect(new URL(r.location + url.search, url.origin).href, 301);
  if (r.kind === "not-found") return plain(404, "not found");
  const f = idx.files[r.path]!;
  const b = await body(idx, f);
  if (!b) return navigate ? loaderPage() : plain(503, "file missing from the cache");
  const headers = fileHeaders(idx, r.path, f);
  headers.set("accept-ranges", "bytes");
  const range = r.status === 200 ? parseRange(req.headers.get("range"), f.s) : "none";
  if (range === "invalid") return new Response(null, { status: 416, headers: { "content-range": "bytes */" + f.s } });
  if (range !== "none") {
    headers.set("content-range", "bytes " + range.start + "-" + range.end + "/" + f.s);
    headers.set("content-length", String(range.end - range.start + 1));
    return new Response(req.method === "HEAD" ? null : b.slice(range.start, range.end + 1), { status: 206, headers });
  }
  let out: Blob = b;
  if (idx.policy.early && /^text\/html\b/i.test(f.t) && earlyAllowed(idx.policy.csp)) {
    const html = await bodyText(idx, f);
    if (html !== null) out = new Blob([withEarlyScript(html)], { type: f.t });
    if (html !== null) headers.set("etag", '"' + f.h + '-e"');
  }
  headers.set("content-length", String(out.size));
  if (req.headers.get("if-none-match") === headers.get("etag")) return new Response(null, { status: 304, headers });
  return new Response(req.method === "HEAD" ? null : out, { status: r.status, headers });
}

const EARLY_TAG = '<script src="/__graft/early.js"></script>';

/** The early script is same-origin: script-src with 'self' admits it, a nonce-only or strict-dynamic policy does not. */
function earlyAllowed(csp: string): boolean {
  const d = csp.split(";").map((x) => x.trim().split(/\s+/));
  const src = d.find((x) => x[0] === "script-src") ?? d.find((x) => x[0] === "default-src");
  return !src || (src.includes("'self'") && !src.includes("'strict-dynamic'"));
}

/** The document with the early script first in its head, before any of the app's scripts run. */
function withEarlyScript(html: string): string {
  const m = /<head(\s[^>]*)?>/i.exec(html);
  if (m) return html.slice(0, m.index + m[0].length) + EARLY_TAG + html.slice(m.index + m[0].length);
  const d = /<!doctype[^>]*>/i.exec(html);
  if (d) return html.slice(0, d.index + d[0].length) + EARLY_TAG + html.slice(d.index + d[0].length);
  return EARLY_TAG + html;
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/__graft/") && url.pathname !== "/__graft/env.json") return;
  e.respondWith(respond(e, url).catch((err) => plain(500, "graft runtime: " + String(err))));
});

// ---- lifecycle and garbage collection ----

/**
 * Drops bindings of clients that are gone, then packages no client uses (except the current one), then files no kept
 * package needs. Packages a loader is still writing (a recent pending record) are kept whole.
 */
async function gc(): Promise<void> {
  await loadBindings();
  const live = new Set((await self.clients.matchAll({ includeUncontrolled: true, type: "all" })).map((c) => c.id));
  const now = Date.now();
  for (const id of [...bindings.keys()]) {
    if (!live.has(id) && now - (boundAt.get(id) ?? 0) > BINDING_GRACE_MS) {
      bindings.delete(id);
      boundAt.delete(id);
      tx("readwrite", (s) => void s.delete(id)).catch(() => undefined);
    }
  }
  const cur = await currentHash();
  const used = new Set([...bindings.values(), ...(cur ? [cur] : [])]);
  const meta = await caches.open(META_CACHE);
  const keep = new Set<string>();
  const keepPacks: string[] = [];
  for (const req of await meta.keys()) {
    const p = new URL(req.url).pathname;
    if (p.startsWith("/__graft/meta/pending/")) {
      const w = (await (await meta.match(req))?.json().catch(() => null)) as PendingWrite | null;
      if (!w || Date.now() - w.since > PENDING_TTL_MS) { await meta.delete(req); continue; }
      for (const h of w.blobs) keep.add(blobKey(h));
      keepPacks.push("/__graft/pack/" + w.contentHash + "/");
      continue;
    }
    if (!p.startsWith("/__graft/meta/pkg/")) continue;
    const h = p.slice("/__graft/meta/pkg/".length);
    if (!used.has(h)) { await meta.delete(req); indexes.delete(h); continue; }
    const idx = await index(h);
    if (idx) for (const k of keysOf(idx)) keep.add(k);
  }
  const blobs = await caches.open(BLOBS_CACHE);
  for (const req of await blobs.keys()) {
    const p = new URL(req.url).pathname;
    if (!keep.has(p) && !keepPacks.some((k) => p.startsWith(k))) { await blobs.delete(req); packs.delete(p); }
  }
}

async function purge(): Promise<void> {
  for (const k of await caches.keys()) await caches.delete(k);
  bindings.clear();
  indexes.clear();
  packs.clear();
  current = null;
  try { (await db()).close(); } catch { /* none */ }
  dbp = null;
  bindingsLoaded = null;
  await new Promise<void>((resolve) => { const r = indexedDB.deleteDatabase(CLIENTS_DB); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });
}

self.addEventListener("message", (e) => {
  const m = e.data as SwRequest;
  const port = e.ports[0];
  const done = (p: Promise<unknown>) => e.waitUntil(p.then((v) => port?.postMessage({ ok: true, v }), (err) => port?.postMessage({ ok: false, error: String(err) })));
  if (m?.type === "current") {
    done((async () => {
      indexes.delete(m.contentHash);
      current = m.contentHash;
      return (await index(m.contentHash)) !== null;
    })());
  } else if (m?.type === "gc") done(gc());
  else if (m?.type === "purge") done(purge());
  else if (m?.type === "state") {
    done((async () => ({
      current: current ?? null,
      bindings: Object.fromEntries(bindings),
      clients: (await self.clients.matchAll({ includeUncontrolled: true, type: "all" })).map((c) => c.id),
      self: (e.source as Client | null)?.id ?? null,
    }))());
  }
});

self.addEventListener("install", () => { void self.skipWaiting(); });
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith("graft-") && k !== BLOBS_CACHE && k !== META_CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});
