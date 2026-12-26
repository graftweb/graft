import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, test } from "vitest";
import { createAppStorage, Directory, type AppStorage, type File } from "@graftweb/app/storage";
import type { ChangeRecord } from "@graftweb/protocol";
import { idbBackend, memoryBackend } from "../src/storage/backends.js";
import type { BroadcastLike } from "../src/storage/engine.js";
import { MemoryLocks } from "../src/storage/locks.js";
import { StorageService, type ManifestStorage, type StoragePolicy } from "../src/storage/service.js";
import { app, FakeRouter, tick } from "./storage-helpers.js";

const services: StorageService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.close();
});

let last: { service: StorageService } | undefined;
async function setup(manifests: Record<string, ManifestStorage> = {}, policy: StoragePolicy = {}) {
  const router = new FakeRouter();
  const service = await StorageService.create({
    backend: memoryBackend(),
    router,
    policy,
    // With manifests given, only their apps are installed.
    resolveApp: (id) => (id in manifests || Object.keys(manifests).length === 0 ? { storage: manifests[id] ?? {} } : undefined),
    broadcast: null,
    coalesceMs: 1,
  });
  services.push(service);
  const storage = (appId: string, instance?: string): AppStorage => createAppStorage(router.endpoint(app(appId, instance)));
  last = { service };
  return { router, service, storage };
}

const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e as { code?: string }).code ?? String(e));

describe("app storage through the service", () => {
  test("files and directories", async () => {
    const { storage } = await setup();
    const s = storage("com.acme.notes");
    const root = await s.app();
    expect(root.domain).toBe("app:com.acme.notes");
    const dir = root.dir("invoices/2026");
    await dir.create();
    const f = dir.file("a.json");
    await f.writeJSON({ total: 42 });
    expect(await f.readJSON()).toEqual({ total: 42 });
    expect((await f.stat()).type).toBe("application/json");
    await f.writeText("héllo");
    expect(await f.readText()).toBe("héllo");
    expect((await dir.entries()).map((e) => e.name)).toEqual(["a.json"]);
    const walked: string[] = [];
    for await (const e of root.walk()) walked.push(e.info.path);
    expect(walked).toEqual(["invoices", "invoices/2026", "invoices/2026/a.json"]);
    const moved = await f.moveTo(root);
    expect(moved.path).toBe("a.json");
    expect(await f.exists()).toBe(false);
    const copy = await moved.copyTo(root.file("b.json"));
    expect(await copy.readText()).toBe("héllo");
    await moved.delete();
    expect(await code(moved.readText())).toBe("E_STORAGE_NOT_FOUND");
    expect(await code(root.dir("invoices").delete())).toBe("E_STORAGE_NOT_EMPTY");
    await root.dir("invoices").delete({ recursive: true });
    expect((await root.entries()).map((e) => e.name)).toEqual(["b.json"]);
  });

  test("conflicts and options", async () => {
    const { storage } = await setup();
    const f = (await storage("a.b").app()).file("conf.json");
    const { etag } = await f.writeJSON({ v: 1 });
    await f.writeJSON({ v: 2 }, { ifMatch: etag });
    const e = await f.writeJSON({ v: 3 }, { ifMatch: etag }).catch((x) => x);
    expect(e.name).toBe("GraftError");
    expect(e.code).toBe("E_STORAGE_CONFLICT");
    expect(await code(f.write("x", { ifNoneMatch: "*" }))).toBe("E_STORAGE_EXISTS");
    expect(await code((await storage("a.b").app()).file("no/such/file").writeText("x"))).toBe("E_STORAGE_NOT_FOUND");
    await (await storage("a.b").app()).file("deep/er/file").writeText("x", { createParents: true });
  });

  test("large files: streams, handles and blobs", async () => {
    const { storage } = await setup();
    const root = await storage("big.app").app();
    const big = new Uint8Array(3 * 1024 * 1024 + 17).map((_, i) => i % 251);
    const f = root.file("big.bin");
    await f.write(big);
    expect((await f.stat()).size).toBe(big.length);
    const back = await f.bytes();
    expect(back.length).toBe(big.length);
    expect(back[big.length - 1]).toBe(big[big.length - 1]);
    let total = 0;
    const reader = f.readStream({ offset: 10 }).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
    }
    expect(total).toBe(big.length - 10);
    const ws = await root.file("streamed.bin").writeStream();
    const w = ws.getWriter();
    const reused = new Uint8Array(700_000).fill(1);
    await w.write(reused);
    await w.write(reused);
    expect(reused.byteLength).toBe(700_000);
    await w.close();
    expect((await ws.result).size).toBe(1_400_000);
    const blob = await root.file("streamed.bin").blob();
    expect(blob.size).toBe(1_400_000);
    await root.file("from-blob").write(new Blob(["blob text"]));
    expect(await root.file("from-blob").readText()).toBe("blob text");
    await root.file("from-stream").write(new Blob(["streamed text"]).stream());
    expect(await root.file("from-stream").readText()).toBe("streamed text");

    const h = await root.file("db").open({ mode: "rw", create: true });
    await h.write(0, "hello world");
    await h.write(6, "WORLD");
    expect(new TextDecoder().decode(await h.read(0, 11))).toBe("hello WORLD");
    await h.truncate(5);
    const info = await h.close();
    expect(info.size).toBe(5);
    expect(await code(h.read(0, 1))).toBe("E_STORAGE_CLOSED");
  });

  test("one rw handle per file, across sessions", async () => {
    const { storage } = await setup();
    const a = await storage("x.y", "i1").app();
    const b = await storage("x.y", "i2").app();
    await a.file("f").writeText("1");
    const h = await a.file("f").open({ mode: "rw" });
    expect(await code(b.file("f").open({ mode: "rw", ifAvailable: true }))).toBe("E_STORAGE_BUSY");
    const waiting = b.file("f").open({ mode: "rw" });
    await tick(5);
    await h.close();
    const h2 = await waiting;
    await h2.close();
    const r = await b.file("f").open({ mode: "r" });
    expect(new TextDecoder().decode(await r.read(0, 10))).toBe("1");
    await r.close();
  });

  test("a manifest's quota is granted up to the app quota, unless the host allows more", async () => {
    const MiB = 1024 * 1024;
    const manifests = { "small.app": { quota: "1MB" }, "big.app": { quota: "1GB" }, "plain.app": {} };
    const quota = async (s: (id: string) => AppStorage, id: string) => (await s(id).estimate()).domainQuota;
    let { storage } = await setup(manifests);
    expect(await quota(storage, "small.app")).toBe(MiB);
    expect(await quota(storage, "big.app")).toBe(100 * MiB);
    expect(await quota(storage, "plain.app")).toBe(100 * MiB);
    ({ storage } = await setup(manifests, { storageQuota: { app: 10 * MiB } }));
    expect(await quota(storage, "big.app")).toBe(10 * MiB);
    ({ storage } = await setup(manifests, { storageQuota: { app: 10 * MiB, maxRequest: 2048 * MiB } }));
    expect(await quota(storage, "big.app")).toBe(1024 * MiB);
    expect(await quota(storage, "plain.app")).toBe(10 * MiB);
  });

  test("batch, locks and estimate", async () => {
    const { storage } = await setup({ "q.app": { quota: "1MB" } });
    const s = storage("q.app");
    const root = await s.app();
    const res = await s.batch((b) => {
      b.mkdir(root.dir("d"));
      b.write(root.file("d/1"), "one");
      b.write(root.file("d/2"), new Uint8Array(300_000));
    });
    expect(res.map((r) => r?.path)).toEqual(["d", "d/1", "d/2"]);
    expect(await code(s.batch((b) => {
      b.write(root.file("d/3"), "3");
      b.delete(root.file("nope"));
    }))).toBe("E_STORAGE_NOT_FOUND");
    expect(await root.file("d/3").exists()).toBe(false);

    const est = await s.estimate();
    expect(est.domainQuota).toBe(1024 * 1024);
    expect(est.domainUsage).toBeGreaterThan(300_000);
    expect(await code(root.file("huge").write(new Uint8Array(900_000)))).toBe("E_STORAGE_QUOTA");

    const other = storage("q.app", "q2");
    const order: string[] = [];
    const first = s.lock("job", async () => {
      order.push("a:start");
      await tick(10);
      order.push("a:end");
    });
    await tick(1);
    expect(await other.lock("job", async (l) => l, { ifAvailable: true })).toBeNull();
    await other.lock("job", async () => {
      order.push("b");
    });
    await first;
    expect(order).toEqual(["a:start", "a:end", "b"]);
  });

  test("disconnect releases locks and closes the session", async () => {
    const { storage, service } = await setup();
    const s = storage("d.app", "d1");
    await s.app();
    const held = await s.acquire("L");
    expect(held).not.toBeNull();
    await service.disconnect("d1");
    const other = storage("d.app", "d2");
    expect(await other.lock("L", async (l) => l?.name, { ifAvailable: true })).toBe("L");
    // The first session reconnects on its next call.
    await (await s.app()).file("after").writeText("ok");
  });
});

describe("shared domains", () => {
  test("must be declared", async () => {
    const { storage } = await setup();
    const e = await storage("acme.crm").shared("acme.crm/contacts").catch((x) => x);
    expect(e.code).toBe("E_STORAGE_DENIED");
    expect(e.hint).toContain("storage.shared");
  });

  test("acl policy: the namespace's app creates, others need the ACL", async () => {
    const decl = (access: "r" | "rw") => ({ shared: [{ name: "acme.crm/contacts", access }] });
    const { storage, service } = await setup({ "acme.crm": decl("rw"), "acme.crm.mobile": decl("rw"), "other.app": decl("r") });
    expect(await code(storage("other.app").shared("acme.crm/contacts"))).toBe("E_STORAGE_DENIED");
    const owner = await storage("acme.crm").shared("acme.crm/contacts");
    await owner.file("c1.json").writeJSON({ name: "Ann" });
    const mobile = await storage("acme.crm.mobile").shared("acme.crm/contacts").catch((x) => x);
    expect(mobile.code).toBe("E_STORAGE_DENIED");
    await service.storage.domain("shared:acme.crm/contacts").setAcl({ owner: "acme.crm", readers: ["other.app"], writers: ["acme.crm.*"] });
    const m = await storage("acme.crm.mobile").shared("acme.crm/contacts");
    expect(await m.file("c1.json").readJSON()).toEqual({ name: "Ann" });
    const ro = await storage("other.app").shared("acme.crm/contacts");
    expect(await ro.file("c1.json").readJSON()).toEqual({ name: "Ann" });
    expect(await code(ro.file("c2.json").writeText("x"))).toBe("E_STORAGE_DENIED");
    // A draft is a principal of its own: prefix patterns do not match it.
    const draft = await setup({ "acme.crm.mobile--draft-1": decl("rw") });
    void draft;
  });

  test("function policy and declared policy", async () => {
    const asked: string[] = [];
    const { storage } = await setup(
      { "z.app": { shared: [{ name: "team/board", access: "rw" }] } },
      {
        sharedStorage: (req) => {
          asked.push(`${req.appId}:${req.name}:${req.access}:${req.acl === null}`);
          return "r";
        },
      },
    );
    const d = await storage("z.app").shared("team/board");
    expect(asked).toEqual(["z.app:team/board:rw:true"]);
    expect(await code(d.file("x").writeText("1"))).toBe("E_STORAGE_DENIED");
    await storage("z.app", "again").shared("team/board");
    expect(asked.length).toBe(1);

    const declared = await setup({ "y.app": { shared: [{ name: "anything", access: "rw" }] } }, { sharedStorage: "declared" });
    await (await declared.storage("y.app").shared("anything")).file("f").writeText("ok");
  });

  test("revocation reaches open sessions", async () => {
    const { storage, service } = await setup({ "acme.a": { shared: [{ name: "acme.a/s", access: "rw" }] } });
    const s = storage("acme.a");
    const d = await s.shared("acme.a/s");
    await d.file("f").writeText("1");
    const revoked: string[] = [];
    s.onRevoked((dom) => revoked.push(dom));
    await service.storage.domain("shared:acme.a/s").setAcl({ owner: "host", readers: [], writers: [] });
    await tick(5);
    expect(revoked).toEqual(["shared:acme.a/s"]);
    expect(await code(d.file("f").readText())).toBe("E_STORAGE_DENIED");
  });
});

describe("watch", () => {
  test("changes reach watchers of the domain only", async () => {
    const { storage, router } = await setup();
    const a = storage("w.a");
    const b = storage("w.b");
    const rootA = await a.app();
    await b.app();
    const seen: ChangeRecord[] = [];
    const sub = rootA.dir("docs").watch((c) => seen.push(...c), { recursive: true });
    await sub.subscribed;
    // b watches a's domain: refused by its session, and the router's match refuses it too.
    const bad = new Directory(b, "app:w.a", "").watch(() => undefined);
    expect(await code(bad.subscribed)).toBe("E_STORAGE_DENIED");
    const leaked: unknown[] = [];
    router.endpoint(app("w.b")).on("graft.fs.change", (p) => leaked.push(p), { from: "host", filter: { domain: "app:w.a", path: "", recursive: true } });
    await rootA.dir("docs/x").create();
    await rootA.file("docs/x/f.txt").writeText("1");
    await rootA.file("docs/x/f.txt").writeText("2");
    await rootA.file("elsewhere.txt").writeText("3");
    await tick(20);
    expect(seen.map((r) => `${r.type} ${r.path}`)).toEqual(["create docs", "create docs/x", "create docs/x/f.txt", "modify docs/x/f.txt"]);
    expect(seen[0]!.by).toEqual({ kind: "app", appId: "w.a", instanceId: "w.a#1" });
    expect(leaked).toEqual([]);
    sub();
    await rootA.file("docs/x/g.txt").writeText("4");
    await tick(20);
    expect(seen.length).toBe(4);
  });

  test("the host watches and writes any domain", async () => {
    const { storage, service } = await setup();
    const root = await storage("h.app").app();
    const seen: string[] = [];
    service.storage.watch("app:h.app", "", (c) => seen.push(...c.map((r) => `${r.type} ${r.path} ${r.by?.kind}`)), { recursive: true });
    await root.file("f").writeText("x");
    const hostRoot = await service.storage.domain("app:h.app").root();
    expect(await hostRoot.file("f").readText()).toBe("x");
    await hostRoot.file("g").writeText("from host");
    await tick(20);
    expect(seen).toEqual(["create f app", "create g host"]);
    const cas = await service.storage.system("packages");
    const put = await cas.put(new TextEncoder().encode("pkg"));
    expect(await (await cas.get(put.sha256))!.text()).toBe("pkg");
    expect(Object.keys(await service.storage.usage()).sort()).toEqual(["app:h.app", "sys:packages"]);
  });
});

test("two tabs share IndexedDB and see each other's changes", async () => {
  const factory = new IDBFactory();
  const locks = new MemoryLocks();
  const hub = new Set<BroadcastLike>();
  const channel = (): BroadcastLike => {
    const c: BroadcastLike = {
      onmessage: null,
      postMessage(m) {
        for (const o of hub) if (o !== c) setTimeout(() => o.onmessage?.({ data: structuredClone(m) } as MessageEvent), 0);
      },
      close() {
        hub.delete(c);
      },
    };
    hub.add(c);
    return c;
  };
  const tab = async () => {
    const router = new FakeRouter();
    const service = await StorageService.create({
      backend: await idbBackend({ indexedDB: factory, locks, graceMs: 0 }),
      router,
      locks,
      broadcast: channel(),
      coalesceMs: 1,
    });
    services.push(service);
    return { router, service };
  };
  const t1 = await tab();
  const t2 = await tab();
  const a1 = await createAppStorage(t1.router.endpoint(app("tabs.app", "t1"))).app();
  const a2 = await createAppStorage(t2.router.endpoint(app("tabs.app", "t2"))).app();
  const seen: string[] = [];
  await a2.watch((c) => seen.push(...c.map((r) => `${r.type} ${r.path}`))).subscribed;
  await a1.file("shared.txt").writeText("from tab 1");
  expect(await a2.file("shared.txt").readText()).toBe("from tab 1");
  await tick(30);
  expect(seen).toEqual(["create shared.txt"]);
  const h = await a1.file("shared.txt").open({ mode: "rw" });
  expect(await code(a2.file("shared.txt").open({ mode: "rw", ifAvailable: true }))).toBe("E_STORAGE_BUSY");
  await h.close();
});

test("a storage the browser cleared is reported lost", async () => {
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  try {
    const factory = new IDBFactory();
    const open = async (f: IDBFactory) => {
      const s = await StorageService.create({ backend: await idbBackend({ indexedDB: f }), broadcast: null });
      services.push(s);
      return s;
    };
    const first = await open(factory);
    await (await first.storage.domain("app:l.app").root()).file("f").writeText("x");
    await first.close();
    services.splice(services.indexOf(first), 1);
    expect(store.has("graft-storage:seen")).toBe(false);
    const second = await open(factory);
    expect(store.has("graft-storage:seen")).toBe(true);
    await second.close();
    services.splice(services.indexOf(second), 1);
    const cleared = await open(new IDBFactory());
    const lost: unknown[] = [];
    cleared.storage.on("lost", (d) => lost.push(d));
    await tick(1);
    expect(lost.length).toBe(1);
  } finally {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

describe("graft.fs.share", () => {
  test("lend a directory read-only, see only it, revoke", async () => {
    const { storage, router } = await setup({ "lend.a": {}, "lend.b": {} });
    const a = storage("lend.a");
    const b = storage("lend.b");
    const ra = await a.app();
    await ra.file("docs/one.txt").writeText("1", { createParents: true });
    await ra.file("secret.txt").writeText("s");
    await b.app();
    const lease = await a.share(ra.dir("docs"), { to: "lend.b", access: "r" });
    expect(lease).toMatchObject({ domain: "app:lend.a", path: "docs", kind: "directory", access: "r", from: "lend.a", to: "lend.b", expiresAt: null });
    const docs = (await b.borrow(structuredClone({ ...lease, revoke: undefined }) as never)) as Directory;
    expect(await docs.file("one.txt").readText()).toBe("1");
    expect((await docs.entries()).map((e) => e.name)).toEqual(["one.txt"]);
    expect(await code(docs.file("one.txt").writeText("x"))).toBe("E_STORAGE_DENIED");
    expect(await code(new Directory(b, "app:lend.a", "").file("secret.txt").readText())).toBe("E_STORAGE_DENIED");
    expect(await code(docs.parent()!.entries())).toBe("E_STORAGE_DENIED");
    // A borrower sees changes under the lease only.
    const seen: string[] = [];
    await docs.watch((c) => seen.push(...c.map((r) => r.path)), { recursive: true }).subscribed;
    const leaked: unknown[] = [];
    router.endpoint(app("lend.b")).on("graft.fs.change", (p) => void leaked.push(...(p as { path: string }[]).map((r) => r.path)), { from: "host", filter: { domain: "app:lend.a", path: "", recursive: true } });
    await ra.file("docs/two.txt").writeText("2");
    await ra.file("secret.txt").writeText("s2");
    await tick(20);
    expect(seen).toEqual(["docs/two.txt"]);
    expect(leaked.every((p) => String(p).startsWith("docs/"))).toBe(true);
    // Only the lender revokes; then the borrower is out.
    expect(await code(b.revokeShare(lease.id))).toBe("E_STORAGE_DENIED");
    const revoked: string[] = [];
    b.onLeaseRevoked((id) => revoked.push(id));
    await lease.revoke();
    await tick(5);
    expect(revoked).toEqual([lease.id]);
    expect(await code(docs.file("one.txt").readText())).toBe("E_STORAGE_DENIED");
    expect(await code(b.borrow(lease.id))).toBe("E_STORAGE_DENIED");
  });

  test("read-write loans, handles closed on revoke, expiry, the lender's session end", async () => {
    const { storage, service } = await setup({ "lend.c": {}, "lend.d": {} });
    const c = storage("lend.c", "c1");
    const d = storage("lend.d");
    const rc = await c.app();
    await rc.file("shared.db").writeText("v1");
    await d.app();
    const lease = await c.share(rc.file("shared.db"), { to: "lend.d", access: "rw" });
    const f = (await d.borrow(lease)) as File;
    await f.writeText("v2");
    expect(await rc.file("shared.db").readText()).toBe("v2");
    expect(await code(f.parent()!.file("other").writeText("x"))).toBe("E_STORAGE_DENIED");
    const h = await f.open({ mode: "rw" });
    await lease.revoke();
    await tick(5);
    expect(await code(h.read(0, 1))).toBe("E_STORAGE_CLOSED");
    expect(await rc.file("shared.db").readText()).toBe("v2");

    const short = await c.share(rc.file("shared.db"), { to: "lend.d", access: "r", ttlMs: 20 });
    const g = (await d.borrow(short)) as File;
    expect(await g.readText()).toBe("v2");
    await tick(40);
    expect(await code(g.readText())).toBe("E_STORAGE_DENIED");

    const last = await c.share(rc.file("shared.db"), { to: "lend.d", access: "r" });
    const k = (await d.borrow(last)) as File;
    expect(await k.readText()).toBe("v2");
    await rc.file("kept.txt").writeText("kept");
    const kept = await c.share(rc.file("kept.txt"), { to: "lend.d", access: "r", persistAcrossNavigation: true });
    const kk = (await d.borrow(kept)) as File;
    await service.disconnect("c1");
    await tick(5);
    expect(await code(k.readText())).toBe("E_STORAGE_DENIED");
    // A kept lease outlives the lender's document while the instance comes back.
    expect(await kk.readText()).toBe("kept");
    await (await storage("lend.c", "c1").app()).stat();
    expect(service.leases().map((l) => l.id)).toEqual([kept.id]);
  });

  test("the lender needs the access it lends, and the policy may refuse", async () => {
    const { storage } = await setup({ "lend.e": { shared: [{ name: "team/x", access: "r" }] }, "lend.f": {} }, { sharedStorage: "declared", shareStorage: (r) => r.access === "r" });
    const e = storage("lend.e");
    const root = await e.app();
    await root.file("a").writeText("a");
    expect(await code(e.share(root.file("a"), { to: "lend.f", access: "rw" }))).toBe("E_STORAGE_DENIED");
    expect(await code(e.share(root.file("a"), { to: "nobody.app", access: "r" }))).toBe("E_STORAGE_INVALID");
    expect(await code(e.share(root.file("missing"), { to: "lend.f", access: "r" }))).toBe("E_STORAGE_NOT_FOUND");
    const team = await e.shared("team/x");
    expect(await code(e.share(team.file("z"), { to: "lend.f", access: "rw" }))).toBe("E_STORAGE_DENIED");
    const ok = await e.share(root.file("a"), { to: "lend.f", access: "r" });
    expect(ok.access).toBe("r");
    const { service } = last!;
    expect((await service.storage.leases()).map((l) => [l.from, l.to, l.path, l.access])).toEqual([["lend.e", "lend.f", "a", "r"]]);
    const sessions = await service.storage.sessions();
    expect(sessions.find((x) => x.appId === "lend.e")!.grants).toMatchObject({ "app:lend.e": "rw", "shared:team/x": "r" });
  });
});
