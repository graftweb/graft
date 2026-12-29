import { BOOT_METHODS } from "@graftweb/protocol";
import type { BootBeginRequest, BootPlan, BootReady, BootReadyAnswer } from "@graftweb/protocol";
import { connectLoader } from "./client.js";
import { hostAllowed } from "./hosts.js";
import type { BootClient } from "./client.js";
import { BLOBS_CACHE, CURRENT_KEY, META_CACHE, PACK_LIMIT, PACK_THRESHOLD, blobKey, keysOf, packKey, pendingKey, pkgKey } from "./shared.js";
import type { PendingWrite, RuntimeFile, RuntimeIndex, SwRequest } from "./shared.js";
import { VERSION } from "./version.js";

const BATCH_FILES = 128;
const BATCH_BYTES = 16 * 1024 * 1024;
const RELOAD_GUARD = "graft:loader-reloads";
const PROBE_CACHE = "graft-probe";

class LoaderError extends Error {
  constructor(public readonly code: string, public readonly reason: string, message: string) { super(message); }
}

/** What went wrong, as the host reports it (docs/design/01 §5.7). */
function toLoaderError(e: unknown): LoaderError {
  const name = (e as { name?: string })?.name;
  const message = String((e as Error)?.message ?? e);
  const code = (e as { code?: unknown })?.code;
  if (typeof code === "string" && code.startsWith("E_")) return new LoaderError(code, "remote", message);
  if (name === "QuotaExceededError") return new LoaderError("E_STORAGE_QUOTA", "runtime-cache", message);
  // Storage in a third-party context refused (Firefox blocking third-party cookies, Safari with storage blocked).
  if (name === "SecurityError") return new LoaderError("E_RUNTIME_UNSUPPORTED", "storage-blocked", message);
  return new LoaderError("E_RUNTIME_UNREACHABLE", "loader", message);
}

const show = (text: string) => { document.body.textContent = text; };

async function acceptHost(origin: string): Promise<boolean> {
  try {
    const r = await fetch("/__graft/runtime.json", { cache: "no-cache" });
    const hosts = ((await r.json()) as { hosts?: unknown }).hosts;
    return Array.isArray(hosts) && hostAllowed(hosts, origin);
  } catch {
    return false;
  }
}

function registerWorker(): Promise<ServiceWorkerRegistration> {
  if (!("serviceWorker" in navigator)) return Promise.reject(new LoaderError("E_RUNTIME_UNSUPPORTED", "sw-unavailable", "service workers are not available here"));
  return navigator.serviceWorker.register("/__graft/sw.js", { scope: "/" }).catch((e: unknown) => {
    throw new LoaderError("E_RUNTIME_UNSUPPORTED", "storage-blocked", "the service worker could not be registered: " + String(e));
  });
}

async function activeWorker(reg: ServiceWorkerRegistration): Promise<ServiceWorker> {
  await navigator.serviceWorker.ready;
  const w = reg.active;
  if (w) return w;
  return new Promise((resolve) => {
    const sw = reg.installing ?? reg.waiting!;
    sw.addEventListener("statechange", () => { if (sw.state === "activated") resolve(sw); });
  });
}

function ask(w: ServiceWorker, m: SwRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = (e) => { const r = e.data as { ok: boolean; v?: unknown; error?: string }; if (r.ok) resolve(r.v); else reject(new Error(r.error)); };
    w.postMessage(m, [ch.port2]);
  });
}

async function cachedPackages(): Promise<string[]> {
  const meta = await caches.open(META_CACHE);
  return (await meta.keys()).map((r) => new URL(r.url).pathname).filter((p) => p.startsWith("/__graft/meta/pkg/")).map((p) => p.slice("/__graft/meta/pkg/".length));
}

/** Fetches the files the cache lacks and writes them: large ones under their hash, small ones into packs (docs/design/01 §5.2). */
async function store(client: BootClient, plan: BootPlan): Promise<RuntimeIndex> {
  const blobs = await caches.open(BLOBS_CACHE);
  const present = new Set((await blobs.keys()).map((r) => new URL(r.url).pathname));
  const files: Record<string, RuntimeFile> = {};
  const small: [string, RuntimeFile][] = [];
  const want: string[] = [];
  for (const [p, f] of Object.entries(plan.files)) {
    const rf: RuntimeFile = { ...f };
    files[p] = rf;
    if (f.s < PACK_THRESHOLD) small.push([p, rf]);
    else if (!present.has(blobKey(f.h))) want.push(f.h);
  }
  const smallHashes = [...new Set(small.map(([, f]) => f.h))];
  const got = new Map<string, Blob>();
  const order = [...smallHashes, ...new Set(want)];
  const sizeOf = new Map(Object.values(plan.files).map((f) => [f.h, f.s]));
  for (let i = 0; i < order.length;) {
    const batch: string[] = [];
    let bytes = 0;
    while (i < order.length && batch.length < BATCH_FILES && (batch.length === 0 || bytes + sizeOf.get(order[i]!)! <= BATCH_BYTES)) {
      bytes += sizeOf.get(order[i]!)!;
      batch.push(order[i++]!);
    }
    const res = await client.call<Blob[]>(BOOT_METHODS.blobs, batch);
    for (let j = 0; j < batch.length; j++) {
      const b = res[j]!;
      const h = batch[j]!;
      if (sizeOf.get(h)! >= PACK_THRESHOLD) await blobs.put(blobKey(h), new Response(b));
      else got.set(h, b);
    }
  }
  // Packs: each distinct small file once, in path order, up to PACK_LIMIT bytes per pack.
  let n = 0;
  let parts: Blob[] = [];
  let off = 0;
  const placed = new Map<string, { p: number; o: number }>();
  const flush = async () => {
    if (parts.length === 0) return;
    await blobs.put(packKey(plan.contentHash, n), new Response(new Blob(parts)));
    n++;
    parts = [];
    off = 0;
  };
  for (const [, f] of small.sort(([a], [b]) => (a < b ? -1 : 1))) {
    let at = placed.get(f.h);
    if (!at) {
      if (off + f.s > PACK_LIMIT) await flush();
      at = { p: n, o: off };
      placed.set(f.h, at);
      parts.push(got.get(f.h)!);
      off += f.s;
    }
    f.p = at.p;
    f.o = at.o;
  }
  await flush();
  const { files: _f, ...rest } = plan;
  return { ...rest, format: 1, files, packs: n };
}

const currentRecord = (contentHash: string) => new Response(JSON.stringify({ contentHash }), { headers: { "content-type": "application/json" } });

/** Writes the package and its index, and makes it the origin's current one. */
async function install(meta: Cache, client: BootClient, plan: BootPlan): Promise<void> {
  const pending: PendingWrite = { contentHash: plan.contentHash, blobs: Object.values(plan.files).map((f) => f.h), since: Date.now() };
  await meta.put(pendingKey(plan.contentHash), new Response(JSON.stringify(pending)));
  const idx = await store(client, plan);
  await meta.put(pkgKey(plan.contentHash), new Response(JSON.stringify(idx), { headers: { "content-type": "application/json" } }));
  await meta.delete(pendingKey(plan.contentHash));
  await meta.put(CURRENT_KEY, currentRecord(plan.contentHash));
}

async function run(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const explicit = location.pathname === "/__graft/init";
  const op = (explicit ? params.get("op") : null) as BootBeginRequest["op"] | null;
  const parent = window.parent !== window ? window.parent : (window.opener as Window | null);
  if (!parent) { show("This page belongs to an app. Open it from its host."); return; }

  const reg = registerWorker();
  reg.catch(() => undefined);
  const client = await connectLoader({ parent, sdk: VERSION, accept: acceptHost, timeoutMs: 15_000 });
  try {
    if (op === "probe") {
      // Can this browser run apps here? Register the service worker and open a cache, then report; nothing is pushed.
      await activeWorker(await reg);
      await caches.open(PROBE_CACHE);
      await caches.delete(PROBE_CACHE);
      await client.call(BOOT_METHODS.ready, { contentHash: "", probe: true } satisfies BootReady);
      return;
    }
    if (op === "purge") {
      const plan = await client.call<BootPlan>(BOOT_METHODS.begin, { runtime: VERSION, have: [], op, sw: "active" } satisfies BootBeginRequest);
      const w = await activeWorker(await reg).catch(() => null);
      if (w) await ask(w, { type: "purge" });
      for (const k of await caches.keys()) await caches.delete(k);
      try { localStorage.clear(); sessionStorage.clear(); } catch { /* none */ }
      for (const d of (await indexedDB.databases?.()) ?? []) if (d.name) indexedDB.deleteDatabase(d.name);
      try { const root = await navigator.storage.getDirectory(); for await (const [name] of (root as unknown as { entries(): AsyncIterable<[string]> }).entries()) await root.removeEntry(name, { recursive: true }); } catch { /* no OPFS */ }
      await (await reg.catch(() => null))?.unregister();
      await client.call(BOOT_METHODS.ready, { contentHash: plan.contentHash, purged: true });
      return;
    }
    const swState: BootBeginRequest["sw"] = await Promise.race([
      reg.then((r): BootBeginRequest["sw"] => (r.active ? "active" : "installing")),
      new Promise<BootBeginRequest["sw"]>((r) => setTimeout(() => r("installing"), 50)),
    ]).catch((): BootBeginRequest["sw"] => "unsupported");
    const have = await cachedPackages();
    const plan = await client.call<BootPlan>(BOOT_METHODS.begin, { runtime: VERSION, have, op: op ?? "load", sw: swState } satisfies BootBeginRequest);
    const meta = await caches.open(META_CACHE);
    let idx = have.includes(plan.contentHash) ? ((await (await meta.match(pkgKey(plan.contentHash)))?.json()) as RuntimeIndex | undefined) : undefined;
    if (idx) {
      const blobs = await caches.open(BLOBS_CACHE);
      for (const k of keysOf(idx)) if (!(await blobs.match(k))) { idx = undefined; break; }
    }
    if (!idx) await install(meta, client, plan);
    else await meta.put(CURRENT_KEY, currentRecord(plan.contentHash));
    const w = await activeWorker(await reg);
    if (!(await ask(w, { type: "current", contentHash: plan.contentHash }))) {
      // WebKit: once the origin's service worker registration is gone (the app unregistered it), the caches that
      // existed then no longer reach the new worker, whatever is written to them. New caches do: start over once.
      await caches.delete(META_CACHE);
      await caches.delete(BLOBS_CACHE);
      await install(await caches.open(META_CACHE), client, plan);
      if (!(await ask(w, { type: "current", contentHash: plan.contentHash }))) {
        throw new LoaderError("E_RUNTIME_UNSUPPORTED", "cache-unreadable", "the service worker cannot read the package cache");
      }
    }
    void ask(w, { type: "gc" }).catch(() => undefined);
    const raw = params.get("to") ?? "/";
    const to = raw.startsWith("/") && !raw.startsWith("//") ? raw : "/";
    const navigate = explicit && op !== "prefetch";
    // The host may navigate the frame itself: it changes the frame's csp attribute first, and a navigation this page
    // started could reach the browser before that change does.
    const answer = await client.call<BootReadyAnswer | undefined>(BOOT_METHODS.ready, { contentHash: plan.contentHash, ...(navigate ? { navigate: to } : {}) } satisfies BootReady);
    if (op === "prefetch") return;
    if (explicit) {
      if (!answer?.navigated) location.replace(to);
    } else {
      // Opened by the catch-all in place of an app page: load that page again, now through the service worker.
      const n = Number(sessionStorage.getItem(RELOAD_GUARD) ?? "0");
      if (n >= 2) throw new LoaderError("E_RUNTIME_UNSUPPORTED", "sw-not-controlling", "the service worker does not serve this page");
      sessionStorage.setItem(RELOAD_GUARD, String(n + 1));
      setTimeout(() => sessionStorage.removeItem(RELOAD_GUARD), 10_000);
      location.reload();
    }
  } catch (e) {
    const le = e instanceof LoaderError ? e : toLoaderError(e);
    await client.call(BOOT_METHODS.error, { code: le.code, reason: le.reason, message: le.message }).catch(() => undefined);
  } finally {
    if (op) client.close();
  }
}

void run().catch((e: unknown) => show("Graft loader: " + String(e)));
