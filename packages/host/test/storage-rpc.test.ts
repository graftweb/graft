import { afterEach, expect, test } from "vitest";
import { createAppStorage } from "@graftweb/app/storage";
import { memoryBackend } from "../src/storage/backends.js";
import { StorageService } from "../src/storage/service.js";
import { harness, sleep, type Harness } from "./rpc-harness.js";

let h: Harness | undefined;
let service: StorageService | undefined;
afterEach(async () => {
  await service?.close();
  h?.close();
  h = undefined;
  service = undefined;
});

test("app storage over the real router and endpoint", async () => {
  h = harness();
  service = await StorageService.create({
    backend: memoryBackend(),
    router: h.router,
    broadcast: null,
    coalesceMs: 1,
    resolveApp: (id) => (id === "com.acme.a" ? { storage: { shared: [{ name: "com.acme/board", access: "rw" }] } } : {}),
  });
  const a = h.instance("com.acme.a", "a1");
  const b = h.instance("com.other.b", "b1");
  const ea = await a.open();
  const eb = await b.open();
  const sa = createAppStorage(ea);
  const sb = createAppStorage(eb);
  const ra = await sa.app();
  const rb = await sb.app();
  expect(ra.domain).toBe("app:com.acme.a");

  const seen: string[] = [];
  const sub = ra.watch((c) => seen.push(...c.map((r) => r.type + " " + r.path)), { recursive: true });
  await sub.subscribed;
  const leaked: unknown[] = [];
  await eb.on("graft.fs.change", (p) => void leaked.push(p), { from: "host", filter: { domain: "app:com.acme.a", path: "", recursive: true } }).subscribed;

  await ra.file("notes/one.txt").writeText("1", { createParents: true });
  await rb.file("mine.txt").writeText("b");
  expect(await ra.file("notes/one.txt").readText()).toBe("1");
  const board = await sa.shared("com.acme/board");
  await board.file("card").writeJSON({ t: 1 });
  expect(await (await sa.shared("com.acme/board")).file("card").readJSON()).toEqual({ t: 1 });
  expect(await sb.shared("com.acme/board").then(() => "ok", (e) => e.code)).toBe("E_STORAGE_DENIED");
  await sleep(30);
  expect(seen).toEqual(["create notes", "create notes/one.txt"]);
  expect(leaked).toEqual([]);

  // A new document in the same instance: the old session ends, the new one connects.
  const held = await sa.acquire("job");
  expect(held).not.toBeNull();
  const ea2 = await a.open();
  await sleep(10);
  const sa2 = createAppStorage(ea2);
  expect(await sa2.lock("job", async (l) => l?.name, { ifAvailable: true })).toBe("job");
  expect(await (await sa2.app()).file("notes/one.txt").readText()).toBe("1");
});
