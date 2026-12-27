import { describe, expect, test } from "vitest";
import { BOOT_METHODS } from "@graftweb/protocol";
import type { Source } from "@graftweb/protocol";
import { createRegistry, memoryContentStore, requestedGrant } from "../src/registry/index.js";
import { RUNTIME_VERSION, buildCsp, embeddedCsp, createLoaderService, memoryHints, originKey, swRuntime } from "../src/runtime/index.js";
import { loaderCsp } from "../src/runtime/csp.js";

const files = { "graft.json": JSON.stringify({ graft: 1, id: "com.acme.app", version: "1.0.0", csp: { "connect-src": ["https://api.acme.com"] }, permissions: { browser: ["camera"], popups: false } }), "index.html": "<p>x</p>" };

describe("runtime provider", () => {
  test("origin keys are stable, DNS-safe and salted", async () => {
    const k = await originKey("com.acme.app");
    expect(k).toMatch(/^[a-z2-7]{26}$/);
    expect(await originKey("com.acme.app")).toBe(k);
    expect(await originKey("com.acme.app", "salt")).not.toBe(k);
    expect(await originKey("com.acme.app", "", "doc-1")).not.toBe(k);
  });

  test("frames", async () => {
    const rt = swRuntime({ origin: "https://{app}.run.example" });
    const reg = createRegistry({ store: memoryContentStore() });
    const app = await reg.install({ files });
    const grant = requestedGrant(app.manifest);
    const origin = await rt.originFor("com.acme.app");
    expect(origin).toBe("https://" + (await originKey("com.acme.app")) + ".run.example");
    const viaLoader = await rt.frameFor("com.acme.app", { grant, route: "/orders/42?x=1" });
    expect(viaLoader.src).toBe(origin + "/__graft/init?to=%2Forders%2F42%3Fx%3D1");
    expect(viaLoader.sandbox).toBe("allow-scripts allow-same-origin allow-forms allow-modals allow-downloads");
    expect(viaLoader.allow).toBe("camera");
    expect((await rt.frameFor("com.acme.app", { grant, route: "/a", direct: true })).src).toBe(origin + "/a");
    expect((await rt.frameFor("com.acme.app", { grant, route: "//evil.example/" , direct: true })).src).toBe(origin + "/");
    expect((await rt.frameFor("com.acme.app", { grant, op: "prefetch" })).src).toBe(origin + "/__graft/init?op=prefetch");
    expect((await rt.frameFor("com.acme.app", { grant: { ...grant, crossOriginIsolated: true }, coi: true })).allow).toBe("camera; cross-origin-isolated");
  });

  test("csp", () => {
    const g = { ...requestedGrant({ permissions: { browser: [], popups: true, downloads: true, forms: true, modals: true }, csp: { "connect-src": ["https://api.acme.com"], "object-src": ["https://x"] }, storage: { shared: [] }, exports: { methods: [], events: [] }, requires: { crossOriginIsolated: false } } as never) };
    const csp = buildCsp(g, ["https://erp.example"]);
    expect(csp).toContain("connect-src 'self' https://api.acme.com");
    expect(csp).toContain("object-src https://x");
    expect(csp).toContain("frame-ancestors https://erp.example");
    expect(csp).toContain("base-uri 'self'");
    // What a frame's csp attribute requires: the fetch directives, which the loader page's default-src 'none' covers.
    const required = embeddedCsp(g);
    expect(required).toContain("connect-src 'self' https://api.acme.com");
    expect(required).not.toMatch(/frame-ancestors|base-uri|form-action/);
    expect(csp.startsWith(required)).toBe(true);
  });

  test("loaderCsp: script lists without nonces, hashes and 'strict-dynamic', with 'self'", () => {
    expect(loaderCsp("default-src 'self'; script-src 'self' blob:; connect-src 'self'")).toBeNull();
    expect(loaderCsp("default-src 'self'; script-src 'self' 'strict-dynamic' 'nonce-a' 'sha256-b'; connect-src 'self'")).toBe("default-src 'self'; script-src 'self'; connect-src 'self'");
    expect(loaderCsp("default-src 'nonce-a'; script-src-elem 'strict-dynamic'")).toBe("default-src 'self'; script-src-elem 'self'");
    expect(loaderCsp("script-src 'none' 'sha384-x' https://cdn.example")).toBe("script-src 'self' https://cdn.example");
  });
});

describe("loader service", () => {
  const setup = async () => {
    const registry = createRegistry({ store: memoryContentStore() });
    await registry.install({ files });
    const runtime = swRuntime({ origin: "https://{app}.run.example" });
    const hints = memoryHints();
    const ready: string[] = [];
    const svc = createLoaderService({
      registry, runtime, hints, hostOrigins: ["https://erp.example"],
      resolve: (c) => (c.kind === "app" && c.instanceId === "i1" ? { appId: "com.acme.app" } : undefined),
      onReady: (_c, h) => ready.push(h),
    });
    return { svc, registry, runtime, hints, ready };
  };
  const me: Source = { kind: "app", appId: "com.acme.app", instanceId: "i1" };

  test("plan, blobs, ready", async () => {
    const { svc, registry, runtime, hints, ready } = await setup();
    const plan = (await svc.methods[BOOT_METHODS.begin]!({ runtime: RUNTIME_VERSION, have: [], op: "load", sw: "installing" }, { caller: me })) as import("@graftweb/protocol").BootPlan;
    expect(plan).toMatchObject({ appId: "com.acme.app", version: "1.0.0", entry: "/index.html", env: { hostOrigins: ["https://erp.example"] } });
    expect(plan.policy.csp).toContain("https://api.acme.com");
    expect(plan.policy.corp).toBe(false);
    expect(plan.policy.history).toBeUndefined();
    const h = plan.files["/index.html"]!.h;
    const [b] = (await svc.methods[BOOT_METHODS.blobs]!([h], { caller: me })) as Blob[];
    expect(await b!.text()).toBe("<p>x</p>");
    await svc.methods[BOOT_METHODS.ready]!({ contentHash: plan.contentHash }, { caller: me });
    expect(hints.get(await runtime.originFor("com.acme.app"))).toBe(plan.contentHash);
    expect(ready).toEqual([plan.contentHash]);
    expect((await registry.get("com.acme.app"))!.contentHash).toBe(plan.contentHash);
  });

  test("a bindable app's documents get the history shim", async () => {
    const { svc, registry } = await setup();
    await registry.install({ files: { ...files, "graft.json": JSON.stringify({ ...JSON.parse(files["graft.json"]), version: "1.1.0", routing: { bindable: true } }) } });
    const plan = (await svc.methods[BOOT_METHODS.begin]!({ runtime: RUNTIME_VERSION, have: [], op: "load", sw: "installing" }, { caller: me })) as import("@graftweb/protocol").BootPlan;
    expect([plan.version, plan.policy.history, plan.policy.embedded]).toEqual(["1.1.0", true, undefined]);
  });

  test("frames that enforce the CSP say so in the boot policy", async () => {
    const registry = createRegistry({ store: memoryContentStore() });
    await registry.install({ files });
    const svc = createLoaderService({
      registry, runtime: swRuntime({ origin: "https://{app}.run.example" }), hints: memoryHints(), hostOrigins: ["https://erp.example"], enforceCsp: true,
      resolve: (c) => (c.kind === "app" && c.instanceId === "i1" ? { appId: "com.acme.app" } : undefined),
    });
    const plan = (await svc.methods[BOOT_METHODS.begin]!({ runtime: RUNTIME_VERSION, have: [], op: "load", sw: "installing" }, { caller: me })) as import("@graftweb/protocol").BootPlan;
    expect(plan.policy.embedded).toBe(true);
  });

  test("refuses other callers and files outside the plan", async () => {
    const { svc } = await setup();
    await expect(svc.methods[BOOT_METHODS.begin]!({}, { caller: { kind: "app", appId: "com.acme.app", instanceId: "i2" } })).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
    await expect(svc.methods[BOOT_METHODS.begin]!({}, { caller: { kind: "app", appId: "com.other", instanceId: "i1" } })).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
    await expect(svc.methods[BOOT_METHODS.blobs]!(["00"], { caller: me })).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
    await svc.methods[BOOT_METHODS.begin]!({}, { caller: me });
    await expect(svc.methods[BOOT_METHODS.blobs]!(["0".repeat(64)], { caller: me })).rejects.toMatchObject({ code: "E_ACCESS_DENIED" });
  });

  test("registers on a router as loader-only methods", async () => {
    const { svc } = await setup();
    const seen: [string, unknown][] = [];
    svc.register({ expose: (n, _fn, o) => seen.push([n, o]) });
    expect(seen).toEqual(Object.values(BOOT_METHODS).map((n) => [n, { loader: true }]));
  });
});
