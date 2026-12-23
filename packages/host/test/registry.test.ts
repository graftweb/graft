import { describe, expect, test } from "vitest";
import { createRegistry, memoryContentStore } from "../src/registry/index.js";
import { importPackage } from "../src/package/index.js";

const pkg = (version: string, files: Record<string, string> = {}, extra: object = {}) => ({
  files: { "graft.json": JSON.stringify({ graft: 1, id: "com.acme.app", version, ...extra }), "index.html": "<p>" + version + "</p>", "lib.js": "shared", ...files },
});

describe("registry", () => {
  test("install, versions, rollback, events", async () => {
    let t = 0;
    const reg = createRegistry({ store: memoryContentStore(), now: () => ++t });
    const events: string[] = [];
    reg.on("installed", (a) => events.push("installed " + a.version));
    reg.on("updated", (a) => events.push("updated " + a.version));
    const a = await reg.install(pkg("1.0.0"));
    expect(a).toMatchObject({ appId: "com.acme.app", activeVersion: "1.0.0", name: "com.acme.app" });
    await reg.install(pkg("1.1.0"));
    expect((await reg.get("com.acme.app"))!.activeVersion).toBe("1.1.0");
    await reg.install(pkg("2.0.0-beta.1"), { activate: false });
    expect((await reg.get("com.acme.app"))!.activeVersion).toBe("1.1.0");
    expect((await reg.versions("com.acme.app")).map((v) => v.version)).toEqual(["1.0.0", "1.1.0", "2.0.0-beta.1"]);
    await reg.setActiveVersion("com.acme.app", "1.0.0");
    expect((await reg.index("com.acme.app")).version).toBe("1.0.0");
    expect(events).toEqual(["installed 1.0.0", "updated 1.1.0", "updated 2.0.0-beta.1", "updated 1.0.0"]);
    await expect(reg.setActiveVersion("com.acme.app", "9.9.9")).rejects.toMatchObject({ code: "E_NOT_FOUND_APP" });
  });

  test("files are stored once and collected when no version refers to them", async () => {
    const store = memoryContentStore();
    let t = 0;
    const reg = createRegistry({ store, now: () => ++t });
    await reg.install(pkg("1.0.0", { "old.js": "only in 1" }));
    await reg.install(pkg("1.1.0"));
    const h = async (s: string) => (await importPackage({ files: { "graft.json": JSON.stringify({ graft: 1, id: "com.acme.x", version: "1.0.0" }), "index.html": "x", "f": s } })).ok;
    expect(await h("x")).toBe(true);
    const i1 = await reg.index("com.acme.app", "1.0.0");
    const oldHash = i1.files["/old.js"]!.h;
    const sharedHash = i1.files["/lib.js"]!.h;
    await reg.install(pkg("1.2.0"), { keepVersions: 0 });
    expect((await reg.versions("com.acme.app")).map((v) => v.version)).toEqual(["1.2.0"]);
    expect(await store.has([oldHash, sharedHash])).toEqual([false, true]);
    await reg.uninstall("com.acme.app");
    expect(await store.has([sharedHash])).toEqual([false]);
    expect(await reg.list()).toEqual([]);
    await expect(reg.get("com.acme.app")).resolves.toBeUndefined();
  });

  test("errors carry the issues", async () => {
    const reg = createRegistry({ store: memoryContentStore() });
    await expect(reg.install({ files: { "graft.json": "{}", "index.html": "" } })).rejects.toMatchObject({ code: "E_MANIFEST_INVALID" });
    await expect(reg.install({ files: { "index.html": "" } })).rejects.toMatchObject({ code: "E_PACKAGE_INVALID" });
    const v = await reg.validate({ files: { "graft.json": "{}", "index.html": "" } });
    expect(v.ok).toBe(false);
    expect(v.issues.length).toBeGreaterThan(0);
  });

  test("drafts get derived ids and publish to the base id", async () => {
    const reg = createRegistry({ store: memoryContentStore() });
    const d1 = await reg.install(pkg("0.1.0"), { draft: true });
    const d2 = await reg.install(pkg("0.1.1"), { draft: true });
    expect([d1.appId, d2.appId]).toEqual(["com.acme.app--draft-1", "com.acme.app--draft-2"]);
    expect(d1.draftOf).toBe("com.acme.app");
    const p = await reg.publish(d2.appId);
    expect(p).toMatchObject({ appId: "com.acme.app", activeVersion: "0.1.1" });
    expect(p.contentHash).not.toBe(d2.contentHash);
    expect((await reg.index("com.acme.app")).appId).toBe("com.acme.app");
  });

  test("grants: requested by default, decided by policy, overridden at install", async () => {
    const reg = createRegistry({
      store: memoryContentStore(),
      decide: (m) => ({ browser: [], popups: false, downloads: false, forms: true, modals: true, csp: {}, shared: [], exports: m.exports, crossOriginIsolated: false }),
    });
    await reg.install(pkg("1.0.0", {}, { permissions: { browser: ["camera"] }, exports: { methods: ["a.b"] } }), { grant: { downloads: true } });
    expect(await reg.grant("com.acme.app")).toMatchObject({ browser: [], popups: false, downloads: true, exports: { methods: ["a.b"], events: [] } });
    const open = createRegistry({ store: memoryContentStore() });
    await open.install(pkg("1.0.0", {}, { permissions: { browser: ["camera"] } }));
    expect((await open.grant("com.acme.app")).browser).toEqual(["camera"]);
  });

  test("export gives an archive that installs to the same content", async () => {
    const reg = createRegistry({ store: memoryContentStore() });
    const a = await reg.install(pkg("1.0.0"));
    const zip = await reg.export("com.acme.app");
    const again = await importPackage(zip);
    if (!again.ok) throw new Error(JSON.stringify(again.issues));
    expect(again.index.contentHash).toBe(a.contentHash);
  });

  test("operations are serialized", async () => {
    const reg = createRegistry({ store: memoryContentStore() });
    await Promise.all(["1.0.0", "1.0.1", "1.0.2", "1.0.3"].map((v) => reg.install(pkg(v), { keepVersions: 10 })));
    expect((await reg.versions("com.acme.app")).length).toBe(4);
  });
});
