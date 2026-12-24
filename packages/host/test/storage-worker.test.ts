import { afterEach, expect, test } from "vitest";
import { createAppStorage } from "@graftweb/app/storage";
import { StorageService } from "../src/storage/service.js";
import { serveStorageWorker } from "../src/storage/serve-worker.js";
import { app, FakeRouter, tick } from "./storage-helpers.js";

const services: StorageService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.close();
});

/** A worker made of a MessageChannel: the same messages and transfers as a real one. */
function channelWorker() {
  const ch = new MessageChannel();
  serveStorageWorker(ch.port2 as unknown as Parameters<typeof serveStorageWorker>[0]);
  ch.port2.start();
  return ch.port1 as unknown as Worker;
}

test("the engine in a storage worker", async () => {
  const router = new FakeRouter();
  const service = await StorageService.create({
    worker: channelWorker(),
    backend: "memory",
    router,
    resolveApp: () => ({ storage: { quota: "2MB" } }),
  });
  services.push(service);
  expect(service.info.kind).toBe("memory");
  const s = createAppStorage(router.endpoint(app("w.app")));
  const root = await s.app();
  const seen: string[] = [];
  await root.watch((c) => seen.push(...c.map((r) => r.path))).subscribed;
  await root.file("a.txt").writeText("in the worker");
  expect(await root.file("a.txt").readText()).toBe("in the worker");
  expect((await s.estimate()).domainQuota).toBe(2 * 1024 * 1024);
  const hostRoot = await service.storage.domain("app:w.app").root();
  expect(await hostRoot.file("a.txt").readText()).toBe("in the worker");
  const cas = await service.storage.system("packages");
  const { sha256 } = await cas.put(new TextEncoder().encode("x"));
  expect(await cas.has([sha256])).toEqual([true]);
  await tick(60);
  expect(seen).toEqual(["a.txt"]);
  expect(Object.keys(await service.storage.usage()).sort()).toEqual(["app:w.app", "sys:packages"]);
});
