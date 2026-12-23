// A malicious app against the storage: raw data-plane requests, lease escapes, quota tricks
// and resource exhaustion (docs/design/03 §3.3, §3.12).
import { afterEach, describe, expect, test } from "vitest";
import { createAppStorage } from "@graftweb/app/storage";
import type { File } from "@graftweb/app/storage";
import type { FsRequest } from "@graftweb/protocol";
import { memoryBackend } from "../src/storage/backends.js";
import { StorageService } from "../src/storage/service.js";
import { harness, type Harness } from "./rpc-harness.js";
import { app, FakeRouter, tick } from "./storage-helpers.js";

const services: StorageService[] = [];
let h: Harness | undefined;
afterEach(async () => {
  for (const s of services.splice(0)) await s.close();
  h?.close();
  h = undefined;
});

async function setup(quota?: number) {
  const router = new FakeRouter();
  const service = await StorageService.create({
    backend: memoryBackend(),
    router,
    broadcast: null,
    coalesceMs: 1,
    resolveApp: () => ({ storage: {} }),
    ...(quota === undefined ? {} : { policy: { storageQuota: { app: quota } } }),
  });
  services.push(service);
  return { router, service };
}

/** Raw requests on a data-plane port, as a hostile app would send them. */
function raw(port: MessagePort) {
  let id = 0;
  const waiting = new Map<number, (v: { ok: boolean; value?: unknown; error?: { code: string } }) => void>();
  port.onmessage = (ev) => {
    for (const m of Array.isArray(ev.data) ? ev.data : [ev.data]) if (m && typeof m.id === "number") waiting.get(m.id)?.(m);
  };
  port.start?.();
  return (body: Record<string, unknown>, transfer: Transferable[] = []) =>
    new Promise<{ ok: boolean; value?: unknown; error?: { code: string } }>((resolve) => {
      const n = ++id;
      waiting.set(n, resolve);
      port.postMessage({ ...body, id: n } as unknown as FsRequest, transfer);
    });
}

const codeOf = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? "ok" : r.error!.code);
const enc = (s: string) => new TextEncoder().encode(s);

describe("raw data-plane requests", () => {
  test("paths cannot leave the domain, other domains are out of reach", async () => {
    const { service } = await setup();
    const { port } = await service.connect(app("evil.app"));
    const call = raw(port);
    await service.storage.domain("app:victim.app").root().then((r) => r.file("secret.txt").writeText("secret"));
    for (const path of ["../app:victim.app/secret.txt", "a/../../b", "a/./b", "a//b", "a\\b", "a\0b", "..", "."]) {
      expect(codeOf(await call({ op: "write", domain: "app:evil.app", path, data: enc("x") })), path).toBe("E_STORAGE_INVALID");
    }
    expect(codeOf(await call({ op: "read", domain: "app:victim.app", path: "secret.txt" }))).toBe("E_STORAGE_DENIED");
    expect(codeOf(await call({ op: "list", domain: "sys:packages", path: "" }))).toBe("E_STORAGE_DENIED");
    for (const domain of ["constructor", "__proto__", "toString", "app:", "evil.app", 42, null]) {
      expect(["E_STORAGE_INVALID", "E_STORAGE_DENIED"], String(domain)).toContain(codeOf(await call({ op: "stat", domain, path: "" })));
    }
    // Moving or copying into another domain needs write access to it.
    await call({ op: "write", domain: "app:evil.app", path: "mine", data: enc("m") });
    expect(codeOf(await call({ op: "copy", domain: "app:evil.app", path: "mine", to: { domain: "app:victim.app", path: "planted" } }))).toBe("E_STORAGE_DENIED");
    expect(codeOf(await call({ op: "copy", domain: "app:victim.app", path: "secret.txt", to: { domain: "app:evil.app", path: "stolen" } }))).toBe("E_STORAGE_DENIED");
    expect(codeOf(await call({ op: "lock", domain: "app:victim.app", name: "x", mode: "exclusive" }))).toBe("E_STORAGE_DENIED");
    expect(codeOf(await call({ op: "estimate", domain: "app:victim.app" }))).toBe("E_STORAGE_DENIED");
    // Malformed bodies are refused, not thrown inside the worker.
    expect(codeOf(await call({ op: "write", domain: "app:evil.app", path: "x", data: { length: 1e12 } }))).toBe("E_STORAGE_INVALID");
    expect(codeOf(await call({ op: "read", domain: "app:evil.app", path: "mine", offset: -1 }))).toBe("E_STORAGE_INVALID");
    expect(codeOf(await call({ op: "nope", domain: "app:evil.app" }))).toBe("E_STORAGE_INVALID");
  });

  test("a request reads at most 16 MiB; resource limits", async () => {
    const { service } = await setup();
    const { port } = await service.connect(app("greedy.app"));
    const call = raw(port);
    await (await service.storage.domain("app:greedy.app").root()).file("big").write(new Uint8Array(20 * 1024 * 1024));
    const r = await call({ op: "read", domain: "app:greedy.app", path: "big" });
    expect((r.value as { data: Uint8Array }).data.byteLength).toBe(16 * 1024 * 1024);
    const ports: MessagePort[] = [];
    const opens: Array<Promise<{ ok: boolean; error?: { code: string } }>> = [];
    for (let i = 0; i < 9; i++) {
      const ch = new MessageChannel();
      ports.push(ch.port1);
      opens.push(call({ op: "rs.open", domain: "app:greedy.app", path: "big", port: ch.port2 }, [ch.port2]));
    }
    const codes = (await Promise.all(opens)).map(codeOf);
    expect(codes.filter((c) => c === "ok").length).toBe(8);
    expect(codes).toContain("E_STORAGE_BUSY");
    for (const p of ports) p.close();
    const locks = await Promise.all(Array.from({ length: 257 }, (_, i) => call({ op: "lock", domain: "app:greedy.app", name: "l" + i, mode: "exclusive" })));
    expect(locks.map(codeOf).filter((c) => c === "E_STORAGE_BUSY").length).toBe(1);
  });
});

test("open rw handles share the domain's room: no quota bypass", async () => {
  const quota = 1024 * 1024;
  const { router } = await setup(quota);
  const s = createAppStorage(router.endpoint(app("quota.app")));
  const root = await s.app();
  const a = await root.file("a").open({ mode: "rw", create: true });
  const b = await root.file("b").open({ mode: "rw", create: true });
  await a.write(0, new Uint8Array(700 * 1024));
  await expect(b.write(0, new Uint8Array(700 * 1024))).rejects.toMatchObject({ code: "E_STORAGE_QUOTA" });
  await a.flush();
  await a.write(700 * 1024, new Uint8Array(100 * 1024));
  await a.close();
  await expect(b.write(0, new Uint8Array(400 * 1024))).rejects.toMatchObject({ code: "E_STORAGE_QUOTA" });
  await b.write(0, new Uint8Array(100 * 1024));
  await b.close();
  expect((await s.estimate()).domainUsage).toBeLessThanOrEqual(quota);
});

test("a borrower cannot leave its lease", async () => {
  const { router, service } = await setup();
  const lender = createAppStorage(router.endpoint(app("lend.x")));
  const root = await lender.app();
  await root.file("docs/a.txt").writeText("a", { createParents: true });
  await root.file("docsx/b.txt").writeText("b", { createParents: true });
  await root.file("secret.txt").writeText("s");
  const lease = await lender.share(root.dir("docs"), { to: "thief.app", access: "rw" });
  const { port } = await service.connect(app("thief.app"));
  const call = raw(port);
  const d = "app:lend.x";
  expect(codeOf(await call({ op: "read", domain: d, path: "docs/a.txt" }))).toBe("ok");
  expect(codeOf(await call({ op: "read", domain: d, path: "docs/../secret.txt" }))).toBe("E_STORAGE_INVALID");
  expect(codeOf(await call({ op: "read", domain: d, path: "docsx/b.txt" }))).toBe("E_STORAGE_DENIED");
  expect(codeOf(await call({ op: "list", domain: d, path: "" }))).toBe("E_STORAGE_DENIED");
  expect(codeOf(await call({ op: "move", domain: d, path: "docs/a.txt", to: { domain: d, path: "a.txt" } }))).toBe("E_STORAGE_DENIED");
  expect(codeOf(await call({ op: "move", domain: d, path: "secret.txt", to: { domain: d, path: "docs/s.txt" } }))).toBe("E_STORAGE_DENIED");
  expect(codeOf(await call({ op: "remove", domain: d, path: "docs", recursive: true }))).toBe("ok");
  expect(codeOf(await call({ op: "batch", domain: d, ops: [{ op: "write", path: "docs/ok", data: enc("1") }, { op: "delete", path: "secret.txt" }] }))).toBe("E_STORAGE_DENIED");
  expect(await root.file("secret.txt").readText()).toBe("s");
  expect(codeOf(await call({ op: "estimate", domain: d }))).toBe("E_STORAGE_DENIED");
  expect(codeOf(await call({ op: "lock", domain: d, name: "x", mode: "exclusive" }))).toBe("E_STORAGE_DENIED");
  // Re-lending what was borrowed is refused: only domain grants lend.
  const thief = createAppStorage(router.endpoint(app("thief.app", "t2")));
  const borrowed = (await thief.borrow(lease)) as unknown as File;
  await expect(thief.share(borrowed, { to: "third.app", access: "r" })).rejects.toMatchObject({ code: "E_STORAGE_DENIED" });
  void tick;
});

test("apps cannot forge storage change events", async () => {
  h = harness();
  const service = await StorageService.create({ backend: memoryBackend(), router: h.router, broadcast: null, coalesceMs: 1, resolveApp: () => ({ storage: {} }) });
  services.push(service);
  const evil = await h.instance("evil.app", "e1").open();
  const victim = await h.instance("victim.app", "v1").open();
  const seen: unknown[] = [];
  await victim.on("graft.fs.change", (p) => void seen.push(p), { from: "*", filter: { domain: "app:victim.app", path: "", recursive: true } }).subscribed;
  expect(() => evil.emit("graft.fs.change", [{ seq: 1, domain: "app:victim.app", type: "delete", path: "everything" }])).toThrow();
  expect(() => evil.expose("graft.fs.connect", () => null)).toThrow();
  await tick(20);
  expect(seen).toEqual([]);
});
