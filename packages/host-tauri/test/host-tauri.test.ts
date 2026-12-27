import "fake-indexeddb/auto";
import { describe, expect, test } from "vitest";
import { createRegistry, memoryContentStore, requestedGrant } from "../../host/src/registry/index.js";
import { NativeContent, tauriBackend, tauriRuntime } from "../src/index.js";
import type { Invoke } from "../src/index.js";

/** The plugin's commands in memory, as the Rust side implements them (packages/host-tauri/tauri-plugin). */
function fakePlugin() {
  const packages = new Map<string, Uint8Array>();
  const bindings = new Map<string, unknown>();
  const objects = new Map<string, Uint8Array>();
  const writers = new Map<number, { id: string; parts: Uint8Array[] }>();
  const files = new Map<number, string>();
  let next = 1;
  const calls: string[] = [];
  const cat = (a: Uint8Array[]) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
  const invoke: Invoke = async (cmd, args, options) => {
    const name = cmd.replace("plugin:graft|", "");
    calls.push(name);
    const a = (args ?? {}) as Record<string, unknown>;
    const h = options?.headers ?? {};
    const notFound = () => { throw { code: "E_STORAGE_NOT_FOUND", message: "missing" }; };
    switch (name) {
      case "pkg_have": return (a.hashes as string[]).map((x) => packages.has(x)) as never;
      case "pkg_put": packages.set(h["x-graft-sha256"]!, args as Uint8Array); return true as never;
      case "pkg_bind": bindings.set(a.key as string, a.binding); return undefined as never;
      case "obj_create": { const n = next++; writers.set(n, { id: a.id as string, parts: [] }); return n as never; }
      case "obj_append": writers.get(Number(h["x-graft-handle"]))!.parts.push((args as Uint8Array).slice()); return undefined as never;
      case "obj_commit": { const w = writers.get(a.handle as number)!; writers.delete(a.handle as number); const d = cat(w.parts); objects.set(w.id, d); return d.length as never; }
      case "obj_abort": writers.delete(a.handle as number); return undefined as never;
      case "obj_size": return (objects.get(a.id as string) ?? notFound()).length as never;
      case "obj_read": { const d = objects.get(a.id as string) ?? notFound(); return d.slice(a.offset as number, (a.offset as number) + (a.length as number)).buffer as never; }
      case "obj_remove": objects.delete(a.id as string); return undefined as never;
      case "obj_list": return [...objects.keys()] as never;
      case "obj_open": { if (!objects.has(a.id as string)) notFound(); const n = next++; files.set(n, a.id as string); return n as never; }
      case "file_size": return objects.get(files.get(a.handle as number)!)!.length as never;
      case "file_read": { const d = objects.get(files.get(a.handle as number)!)!; return d.slice(a.offset as number, (a.offset as number) + (a.length as number)).buffer as never; }
      case "file_write": {
        const id = files.get(Number(h["x-graft-handle"]))!;
        const off = Number(h["x-graft-offset"]);
        const data = args as Uint8Array;
        const cur = objects.get(id)!;
        const out = new Uint8Array(Math.max(cur.length, off + data.length));
        out.set(cur); out.set(data, off);
        objects.set(id, out);
        return data.length as never;
      }
      case "file_truncate": { const id = files.get(a.handle as number)!; const cur = objects.get(id)!; const out = new Uint8Array(a.size as number); out.set(cur.subarray(0, a.size as number)); objects.set(id, out); return undefined as never; }
      case "file_flush": case "file_close": return undefined as never;
      case "estimate": return { usage: [...objects.values()].reduce((n, d) => n + d.length, 0), persisted: true } as never;
    }
    throw new Error("unknown command " + name);
  };
  return { invoke, packages, bindings, objects, calls };
}

describe("tauriRuntime", () => {
  test("pushes missing files, binds the origin, and frames point at graft://<key>/", async () => {
    const plugin = fakePlugin();
    const registry = createRegistry({ store: memoryContentStore() });
    const app = await registry.install({ files: { "graft.json": JSON.stringify({ graft: 1, id: "com.acme.t", version: "1.0.0" }), "index.html": "<p>t</p>", "a.js": "1" } });
    const rt = tauriRuntime({ invoke: plugin.invoke });
    expect(rt.pushesPackages).toBe(false);
    const index = await registry.index(app.appId);
    const pkg = { index, blob: (h: string) => registry.blob(h), csp: "default-src 'self'", hostOrigins: ["tauri://localhost"] };
    const spec = await rt.frameFor(app.appId, { grant: requestedGrant(app.manifest), route: "/orders/1", pkg });
    const origin = await rt.originFor(app.appId);
    expect(origin).toMatch(/^graft:\/\/[a-z2-7]{26}$/);
    expect(spec).toMatchObject({ src: origin + "/orders/1", origin });
    expect(plugin.packages.size).toBe(3);
    const key = origin.slice("graft://".length);
    expect(plugin.bindings.get(key)).toMatchObject({ appId: "com.acme.t", contentHash: index.contentHash, csp: "default-src 'self'", env: { hostOrigins: ["tauri://localhost"], caps: ["history"] }, early: false, history: false });
    // A second frame pushes nothing.
    plugin.calls.length = 0;
    await rt.frameFor(app.appId, { grant: requestedGrant(app.manifest), pkg });
    expect(plugin.calls).toEqual(["pkg_have", "pkg_bind"]);
    await expect(rt.frameFor(app.appId, { grant: requestedGrant(app.manifest) })).rejects.toMatchObject({ code: "E_RUNTIME_UNSUPPORTED" });
  });

  test("on Windows and Android, apps are on http(s)://graft.<key>.localhost", async () => {
    const plugin = fakePlugin();
    const registry = createRegistry({ store: memoryContentStore() });
    const app = await registry.install({ files: { "graft.json": JSON.stringify({ graft: 1, id: "com.acme.t", version: "1.0.0" }), "index.html": "<p>t</p>" } });
    const rt = tauriRuntime({ invoke: plugin.invoke, origins: "localhost" });
    const origin = await rt.originFor(app.appId);
    expect(origin).toMatch(/^http:\/\/graft\.[a-z2-7]{26}\.localhost$/);
    const pkg = { index: await registry.index(app.appId), blob: (h: string) => registry.blob(h), csp: "default-src 'self'", hostOrigins: ["http://tauri.localhost"] };
    const spec = await rt.frameFor(app.appId, { grant: requestedGrant(app.manifest), route: "/a", pkg });
    expect(spec).toMatchObject({ src: origin + "/a", origin });
    // The plugin binds the key alone: the protocol gets graft://<key>.localhost/ and drops ".localhost".
    expect([...plugin.bindings.keys()]).toEqual([origin.slice("http://graft.".length, -".localhost".length)]);
  });
});

describe("tauriBackend", () => {
  test("contents go to the plugin's object store; metadata stays in IndexedDB", async () => {
    const plugin = fakePlugin();
    const backend = await tauriBackend({ invoke: plugin.invoke, name: "graft-tauri-test-" + Math.random() });
    expect(backend.kind).toBe("tauri");
    const d = await backend.openDomain("app:com.acme.t", { create: true });
    const big = new Uint8Array(200_000).map((_, i) => i % 251);
    await d.write("big.bin", big, { createParents: true });
    await d.write("small.txt", new TextEncoder().encode("hi"));
    expect(plugin.objects.size).toBe(1);
    expect((await d.read("big.bin")).data).toEqual(big);
    expect(new TextDecoder().decode((await d.read("small.txt")).data)).toBe("hi");
    const f = await d.open("big.bin", "rw");
    await f.write(0, new Uint8Array([9, 9, 9]));
    await f.close();
    expect([...(await d.read("big.bin", 0, 4)).data]).toEqual([9, 9, 9, 3]);
    expect((await backend.estimate()).persisted).toBe(true);
  });

  test("NativeContent round trip", async () => {
    const plugin = fakePlugin();
    const c = new NativeContent(plugin.invoke);
    const w = await c.create("0123456789abcdef0123456789abcdef");
    await w.write(new Uint8Array([1, 2]));
    await w.write(new Uint8Array([3]));
    expect(await w.close()).toBe(3);
    expect([...(await c.read("0123456789abcdef0123456789abcdef", 1, 10))]).toEqual([2, 3]);
    expect(await (await c.blob("0123456789abcdef0123456789abcdef", "text/plain")).arrayBuffer()).toEqual(new Uint8Array([1, 2, 3]).buffer);
    const ids: string[] = [];
    for await (const id of c.list()) ids.push(id);
    expect(ids).toEqual(["0123456789abcdef0123456789abcdef"]);
    await expect(c.size("ffffffffffffffffffffffffffffffff")).rejects.toMatchObject({ code: "E_STORAGE_NOT_FOUND" });
  });
});
