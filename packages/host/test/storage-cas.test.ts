import { expect, test } from "vitest";
import { memoryBackend } from "../src/storage/backends.js";
import { contentStore } from "../src/storage/cas.js";
import { Sha256 } from "../src/storage/sha256.js";

const hex = async (b: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>)), (x) => x.toString(16).padStart(2, "0")).join("");

test("incremental sha256 matches WebCrypto", async () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 1000, 100_003]) {
    const data = new Uint8Array(n).map((_, i) => (i * 31 + 7) & 0xff);
    const h = new Sha256();
    for (let i = 0; i < n; i += 37) h.update(data.subarray(i, i + 37));
    expect(h.digestHex()).toBe(await hex(data));
  }
});

test("content store", async () => {
  const backend = memoryBackend();
  const cas = contentStore(await backend.openDomain("sys:packages", { create: true }));
  const a = new TextEncoder().encode("hello");
  const put = await cas.put(a);
  const ha = await hex(a);
  expect(put).toEqual({ sha256: ha, size: 5, existed: false });
  expect((await cas.put(new Blob([a]))).existed).toBe(true);
  expect((await cas.put(a, { sha256: ha.toUpperCase() })).existed).toBe(true);
  await expect(cas.put(new TextEncoder().encode("x"), { sha256: ha.replace(/^./, "0") })).rejects.toMatchObject({
    code: "E_STORAGE_INVALID",
  });
  expect(await (await cas.get(ha))!.text()).toBe("hello");
  expect(await cas.has([ha, "0".repeat(64)])).toEqual([true, false]);
  await cas.delete([ha, "0".repeat(64)]);
  expect(await cas.get(ha)).toBeNull();

  const stream = new Blob([new Uint8Array(70_000).fill(3)]).stream();
  const s = await cas.put(stream);
  expect(s.sha256).toBe(await hex(new Uint8Array(70_000).fill(3)));
  expect(s.size).toBe(70_000);

  await cas.setJSON("index/com.acme.app", { versions: ["1.0.0"] });
  expect(await cas.getJSON("index/com.acme.app")).toEqual({ versions: ["1.0.0"] });
  expect(await cas.getJSON("missing")).toBeNull();
  await cas.setJSON("index/com.acme.app", null);
  expect(await cas.getJSON("index/com.acme.app")).toBeNull();
});
