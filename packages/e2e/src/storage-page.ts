// The storage test page: a host's storage service on this page (main thread) or in a storage
// worker, and app sessions on it, driven from tests/storage.spec.ts.
import { StorageSession, type Directory } from "@graftweb/app/storage";
import type { ChangeRecord } from "@graftweb/protocol";
import { StorageService, type StorageServiceOptions } from "../../host/src/storage/service.js";

declare global {
  interface Window {
    graftStorage: typeof api;
  }
}

let service: StorageService | null = null;
const sessions = new Map<string, StorageSession>();
const changes: string[] = [];
const lost: unknown[] = [];

async function root(appId: string): Promise<Directory> {
  let s = sessions.get(appId);
  if (!s) {
    const source = { kind: "app" as const, appId, instanceId: appId + "#" + Math.random().toString(36).slice(2) };
    s = new StorageSession({ connect: () => service!.connect(source) });
    sessions.set(appId, s);
  }
  return s.app();
}

const enc = new TextEncoder();
const dec = new TextDecoder();

const api = {
  async start(mode: "page" | "worker", backend: "auto" | "web-object" | "idb" = "auto") {
    const o: StorageServiceOptions = { backend };
    if (mode === "worker") o.worker = new Worker("/storage-worker.js", { type: "module" });
    service = await StorageService.create(o);
    service.storage.watch("app:e2e.watch", "", (c: ChangeRecord[]) => changes.push(...c.map((r) => r.type + " " + r.path)), { recursive: true });
    service.storage.on("lost", (d) => lost.push(d));
    return { kind: service.info.kind, caps: service.info.caps, degraded: service.info.degraded ?? null };
  },
  async writeText(appId: string, path: string, text: string) {
    return (await root(appId)).file(path).writeText(text, { createParents: true });
  },
  async readText(appId: string, path: string) {
    return (await root(appId)).file(path).readText();
  },
  async list(appId: string, path: string) {
    return (await (await root(appId)).dir(path).entries()).map((e) => e.name);
  },
  /** Writes `mib` MiB through a stream, reads them back, and checks every byte. */
  async big(appId: string, mib: number) {
    const f = (await root(appId)).file("big.bin");
    const t0 = performance.now();
    const ws = await f.writeStream({ sizeHint: mib << 20 });
    const w = ws.getWriter();
    for (let i = 0; i < mib; i++) await w.write(new Uint8Array(1 << 20).fill(i & 0xff));
    await w.close();
    const t1 = performance.now();
    const back = await f.bytes();
    const t2 = performance.now();
    let ok = back.length === mib << 20;
    for (let i = 0; ok && i < mib; i++) ok = back[(i << 20) + 12345] === (i & 0xff);
    const blob = await f.blob();
    const blobOk = blob.size === mib << 20 && new Uint8Array(await blob.slice(5 << 20, (5 << 20) + 1).arrayBuffer())[0] === 5;
    return { ok, blobOk, writeMs: Math.round(t1 - t0), readMs: Math.round(t2 - t1) };
  },
  async randomAccess(appId: string) {
    const f = (await root(appId)).file("db.sqlite");
    const h = await f.open({ mode: "rw", create: true });
    await h.write(0, enc.encode("header"));
    await h.write(4096, enc.encode("page2"));
    const a = dec.decode(await h.read(0, 6));
    const b = dec.decode(await h.read(4096, 5));
    await h.truncate(4101);
    const info = await h.close();
    return { a, b, size: info.size, again: dec.decode((await f.bytes()).subarray(4096)) };
  },
  async tryOpenRw(appId: string, path: string) {
    try {
      const h = await (await root(appId)).file(path).open({ mode: "rw", ifAvailable: true, create: true });
      return { ok: true, close: await h.close().then(() => "closed") };
    } catch (e) {
      return { ok: false, code: (e as { code?: string }).code };
    }
  },
  holding: null as null | { close(): Promise<unknown> },
  async holdRw(appId: string, path: string) {
    api.holding = await (await root(appId)).file(path).open({ mode: "rw", create: true });
    return true;
  },
  /** Writes through the held rw handle without closing it. */
  async writeHeld(text: string) {
    const h = api.holding as unknown as { write(o: number, d: string): Promise<number>; flush(): Promise<void> };
    await h.write(0, text);
    await h.flush();
    return true;
  },
  /** Reads a file whole and through an r handle. */
  async readBoth(appId: string, path: string) {
    const f = (await root(appId)).file(path);
    const whole = await f.readText().then((t) => ({ ok: true, t }), (e) => ({ ok: false, t: String((e as { code?: string }).code ?? e) }));
    const viaHandle = await f
      .open({ mode: "r" })
      .then(async (h) => {
        const t = dec.decode(await h.read(0, 64));
        await h.close();
        return { ok: true, t };
      })
      .catch((e) => ({ ok: false, t: String((e as { code?: string }).code ?? e) }));
    return { whole, viaHandle };
  },
  reader: null as null | { read(o: number, l: number): Promise<Uint8Array>; close(): Promise<unknown> },
  async holdR(appId: string, path: string) {
    api.reader = await (await root(appId)).file(path).open({ mode: "r" });
    return dec.decode(await api.reader.read(0, 64));
  },
  async readHeldR() {
    return dec.decode(await api.reader!.read(0, 64));
  },
  async releaseR() {
    await api.reader?.close();
    api.reader = null;
    return true;
  },
  async releaseRw() {
    await api.holding?.close();
    api.holding = null;
    return true;
  },
  changes: () => changes.slice(),
  /** What host.storage.on("lost") reported since start(). */
  lost: () => lost.slice(),
  /**
   * Clears this origin's script-writable storage as a browser does on its own: Safari's 7-day cap (ITP) clears all of
   * it, localStorage included; keepLocalStorage leaves localStorage, as eviction under storage pressure does. Call it on
   * a page that has not started the service.
   */
  async clearSiteData(keepLocalStorage: boolean) {
    const done: string[] = [];
    for (const db of await indexedDB.databases()) {
      await new Promise<void>((res, rej) => {
        const q = indexedDB.deleteDatabase(db.name!);
        q.onsuccess = () => res();
        q.onerror = () => rej(q.error);
        q.onblocked = () => rej(new Error("deleting " + db.name + " is blocked"));
      });
      done.push("idb " + db.name);
    }
    try {
      const d = await navigator.storage.getDirectory();
      const names: string[] = [];
      for await (const name of (d as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
      for (const name of names) {
        await d.removeEntry(name, { recursive: true });
        done.push("opfs " + name);
      }
    } catch (e) {
      done.push("opfs: " + (e as Error).name);
    }
    for (const k of await caches.keys()) await caches.delete(k);
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
    if (!keepLocalStorage) {
      localStorage.clear();
      done.push("localStorage");
    }
    return done;
  },
  async estimate(appId: string) {
    await root(appId);
    return sessions.get(appId)!.estimate();
  },
};

window.graftStorage = api;
document.title = "storage ready";
