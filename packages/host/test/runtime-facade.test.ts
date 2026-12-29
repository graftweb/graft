import { describe, expect, test } from "vitest";
import { BOOT_METHODS } from "@graftweb/protocol";
import { createRegistry, memoryContentStore } from "../src/registry/index.js";
import { facadeRegistry, graftRuntime, memoryHints, swRuntime } from "../src/runtime/index.js";
import type { Dom, Router } from "../src/deps.js";

const files = (v: string) => ({ files: { "graft.json": JSON.stringify({ graft: 1, id: "com.acme.f", version: v }), "index.html": v } });

describe("facade adapters", () => {
  test("registry events carry the app", async () => {
    const reg = createRegistry({ store: memoryContentStore() });
    const purged: string[] = [];
    const fr = facadeRegistry(reg, async (id, o) => { if (o.purgeRuntime) purged.push(id); });
    const seen: string[] = [];
    fr.subscribe((e) => seen.push(e.type + " " + (e.type === "uninstalled" ? e.appId : e.app.activeVersion + (e.type === "updated" ? " from " + e.previousVersion : ""))));
    await fr.install(files("1.0.0"));
    await fr.install(files("1.1.0"));
    await fr.uninstall("com.acme.f", { purgeRuntime: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(seen).toEqual(["installed 1.0.0", "updated 1.1.0 from 1.0.0", "uninstalled com.acme.f"]);
    expect(purged).toEqual(["com.acme.f"]);
  });

  test("plans use the delivery hint; prewarm drives a hidden loader frame", async () => {
    const registry = createRegistry({ store: memoryContentStore() });
    const app = await registry.install(files("1.0.0"));
    const provider = swRuntime({ origin: "https://{app}.run.example" });
    const hints = memoryHints();
    const rt = graftRuntime({ registry, provider, hints, hostOrigins: ["https://host.example"], coi: false });
    const p1 = await rt.plan(app as never, { instanceId: "i1", version: "1.0.0", route: "/x" });
    expect(p1.direct).toBe(false);
    expect(p1.src).toBe(p1.origin + "/__graft/init?to=%2Fx");
    expect(p1.csp).toBeUndefined();
    const enforced = graftRuntime({ registry, provider, hints: memoryHints(), hostOrigins: ["https://host.example"], coi: false, enforceCsp: true });
    expect((await enforced.plan(app as never, { instanceId: "i0", version: "1.0.0", route: "/x" })).csp).toContain("default-src 'self'");

    const exposed = new Map<string, (...a: unknown[]) => unknown>();
    const attached: string[] = [];
    const channel: ((e: unknown) => void)[] = [];
    const router = {
      onChannel: (_id: string, fn: (e: unknown) => void) => { channel.push(fn); return () => undefined; },
      expose: (n: string, fn: (...a: unknown[]) => unknown) => { exposed.set(n, fn); return () => undefined; },
      attach: (i: { instanceId: string }) => {
        attached.push(i.instanceId);
        // The hidden frame's loader: begin, then ready.
        queueMicrotask(async () => {
          const ctx = { caller: { kind: "app", appId: "com.acme.f", instanceId: i.instanceId } };
          const plan = (await exposed.get(BOOT_METHODS.begin)!({}, ctx)) as { contentHash: string };
          await exposed.get(BOOT_METHODS.ready)!({ contentHash: plan.contentHash }, ctx);
        });
      },
      detach: () => undefined,
    } as unknown as Router;
    const frames: string[] = [];
    const dom = {
      createFrame: (plan: { src: string }) => { frames.push(plan.src); return { contentWindow: {} }; },
      place: () => undefined,
      remove: () => undefined,
    } as unknown as Dom;
    rt.bind(router, dom);
    expect([...exposed.keys()]).toEqual(Object.values(BOOT_METHODS));
    await rt.prewarm(app as never);
    expect(frames).toEqual([p1.origin + "/__graft/init?op=prefetch"]);
    const p2 = await rt.plan(app as never, { instanceId: "i2", version: "1.0.0", route: "/x" });
    expect(p2.direct).toBe(true);
    expect(p2.src).toBe(p1.origin + "/x");

    // Once an app document of the instance connected, its loader methods are closed: an app cannot call
    // graft.boot.* by claiming to be a loader; a new loader document (self-healing) opens them again.
    const ctx = { caller: { kind: "app", appId: "com.acme.f", instanceId: "i2" } };
    await exposed.get(BOOT_METHODS.begin)!({}, ctx);
    for (const fn of channel) fn({ type: "connected", instanceId: "i2", role: "app", docSeq: 2 });
    await expect(exposed.get(BOOT_METHODS.begin)!({}, ctx)).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
    await expect(exposed.get(BOOT_METHODS.blobs)!([], ctx)).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
    for (const fn of channel) fn({ type: "connected", instanceId: "i2", role: "loader", docSeq: 3 });
    await expect(exposed.get(BOOT_METHODS.begin)!({}, ctx)).resolves.toMatchObject({ appId: "com.acme.f" });
  });

  test("an app whose scripts need nonces, hashes or 'strict-dynamic': the loader page gets an attribute it meets", async () => {
    const registry = createRegistry({ store: memoryContentStore() });
    const app = await registry.install({ files: { "graft.json": JSON.stringify({ graft: 1, id: "com.acme.k", version: "1.0.0", csp: { "script-src": ["'strict-dynamic'", "'nonce-n1'"] } }), "index.html": "x" } });
    const provider = swRuntime({ origin: "https://{app}.run.example" });
    const hints = memoryHints();
    const rt = graftRuntime({ registry, provider, hints, hostOrigins: ["https://host.example"], coi: false, enforceCsp: true });
    const cold = await rt.plan(app as never, { instanceId: "i1", version: "1.0.0", route: "/x" });
    expect(cold.direct).toBe(false);
    expect(cold.appCsp).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: 'strict-dynamic' 'nonce-n1'");
    expect(cold.csp).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:;");
    expect(cold.csp).not.toMatch(/nonce|strict-dynamic/);
    hints.set(cold.origin, app.contentHash);
    const warm = await rt.plan(app as never, { instanceId: "i2", version: "1.0.0", route: "/x" });
    expect([warm.direct, warm.src, warm.csp, warm.appCsp]).toEqual([true, cold.origin + "/x", cold.appCsp, undefined]);
    expect(warm.fallback).toMatchObject({ direct: false, src: cold.origin + "/__graft/init?to=%2Fx", csp: cold.csp, appCsp: cold.appCsp });
    // The loader's ready reaches the instance before the loader is answered.
    const seen: [string, string | undefined][] = [];
    let navigates = false;
    rt.onLoaderReady!((id, to) => (seen.push([id, to]), navigates));
    const ctx = { caller: { kind: "app" as const, appId: "com.acme.k", instanceId: "i1" } };
    const ready = async (arg: Record<string, unknown>) => {
      const plan = (await rt.loader.methods[BOOT_METHODS.begin]!({}, ctx)) as { contentHash: string };
      return rt.loader.methods[BOOT_METHODS.ready]!({ contentHash: plan.contentHash, ...arg }, ctx);
    };
    expect(await ready({})).toBeUndefined();
    // A loader that says where it goes: the host may take the frame there itself, and tells it so. Only paths of its origin.
    navigates = true;
    expect(await ready({ navigate: "/x" })).toEqual({ navigated: true });
    expect(await ready({ navigate: "//evil.example/x" })).toEqual({ navigated: true });
    navigates = false;
    expect(await ready({ navigate: "/x" })).toBeUndefined();
    expect(seen).toEqual([["i1", undefined], ["i1", "/x"], ["i1", undefined], ["i1", "/x"]]);
  });

  test("check: a hidden probe frame that gets no package, and reports ok or the loader's reason", async () => {
    const registry = createRegistry({ store: memoryContentStore() });
    const provider = swRuntime({ origin: "https://{app}.run.example" });
    const rt = graftRuntime({ registry, provider, hints: memoryHints(), hostOrigins: ["https://host.example"], coi: false });
    const exposed = new Map<string, (...a: unknown[]) => unknown>();
    let answer: (ctx: unknown) => Promise<unknown> = async () => undefined;
    const router = {
      onChannel: () => () => undefined,
      expose: (n: string, fn: (...a: unknown[]) => unknown) => { exposed.set(n, fn); return () => undefined; },
      attach: (i: { instanceId: string; appId: string }) => {
        queueMicrotask(() => void answer({ caller: { kind: "app", appId: i.appId, instanceId: i.instanceId } }));
      },
      detach: () => undefined,
    } as unknown as Router;
    const frames: string[] = [];
    const dom = { createFrame: (p: { src: string }) => { frames.push(p.src); return { contentWindow: {} }; }, place: () => undefined, remove: () => undefined } as unknown as Dom;
    rt.bind(router, dom);
    const refused: unknown[] = [];
    answer = async (ctx) => {
      refused.push(await Promise.resolve(exposed.get(BOOT_METHODS.begin)!({}, ctx)).catch((e) => e.code));
      await exposed.get(BOOT_METHODS.ready)!({ contentHash: "", probe: true }, ctx);
    };
    await expect(rt.check()).resolves.toEqual({ frame: "ok" });
    expect(refused).toEqual(["E_ACCESS_DENIED"]);
    expect(frames[0]).toMatch(/^https:\/\/[a-z2-7]{26}\.run\.example\/__graft\/init\?op=probe$/);
    answer = (ctx) => Promise.resolve(exposed.get(BOOT_METHODS.error)!({ code: "E_RUNTIME_UNSUPPORTED", reason: "storage-blocked", message: "SecurityError" }, ctx));
    await expect(rt.check()).resolves.toEqual({ frame: "storage-blocked", code: "E_RUNTIME_UNSUPPORTED", message: "SecurityError" });
  });
});
