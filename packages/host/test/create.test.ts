// createHost's assembly (router, registry on storage, runtime with its loader service, facade) in process.
import { afterEach, describe, expect, test } from "vitest";
import { assembleHost, capPlan } from "../src/create.js";
import type { GraftHost } from "../src/host.js";
import { FakeWindow, fakeDom, silent, until } from "./facade-harness.js";

const enc = new TextEncoder();
const manifest = (id: string, version = "0.1.0") => enc.encode(JSON.stringify({ graft: 1, id, name: id, version, entry: "/index.html" }));
const files = (id: string, version?: string) => ({ "graft.json": manifest(id, version), "index.html": enc.encode("<!doctype html><title>x</title>") });

let hosts: GraftHost[] = [];
afterEach(async () => {
  for (const h of hosts) await h.dispose();
  hosts = [];
});

async function setup() {
  const win = new FakeWindow();
  const dom = fakeDom(win);
  const host = await assembleHost(
    { runtime: { origin: "https://{app}.run.example" }, storage: "memory", name: "ERP", logger: silent },
    { window: win, dom, heartbeatMs: 0 },
  );
  hosts.push(host);
  return { host, dom };
}

describe("assembled host", () => {
  test("install, list, mount through the runtime provider, connect, call", async () => {
    const { host, dom } = await setup();
    const report = await host.apps.validate({ files: files("com.acme.report") });
    expect(report.ok).toBe(true);
    const installed = await host.apps.install({ files: files("com.acme.report") });
    expect(installed).toMatchObject({ appId: "com.acme.report", activeVersion: "0.1.0" });
    expect((await host.apps.list()).map((a) => a.appId)).toEqual(["com.acme.report"]);

    host.expose("erp.ping", () => "pong");
    const inst = host.mount("com.acme.report", "box", { route: "/orders" });
    await until(() => dom.frames.length === 1);
    const frame = dom.frames[0]!;
    // First load: no delivery hint yet, so the frame goes through the loader page.
    expect(frame.plan.src).toMatch(/^https:\/\/[a-z2-7]{26}\.run\.example\/__graft\/init\?to=%2Forders$/);
    expect(frame.plan.sandbox).toContain("allow-scripts");
    const app = await frame.open();
    app.ready();
    await inst.ready;
    await expect(app.call("host", "erp.ping")).resolves.toBe("pong");
  });

  test("app storage lives in the host's storage, in the app's own domain", async () => {
    const { host, dom } = await setup();
    await host.apps.install({ files: files("com.acme.notes") });
    const inst = host.mount("com.acme.notes", "box");
    await until(() => dom.frames.length === 1);
    const app = await dom.frames[0]!.open();
    app.ready();
    await inst.ready;
    const root = await app.storage.app();
    await root.file("notes/today.txt").writeText("hello", { createParents: true } as never);
    await expect(root.file("notes/today.txt").readText()).resolves.toBe("hello");
    const seen = await (await host.storage.domain("app:com.acme.notes").root()).file("notes/today.txt").readText();
    expect(seen).toBe("hello");
    // Not declared in the manifest: refused.
    await expect(app.storage.shared("acme.crm/contacts")).rejects.toMatchObject({ code: "E_STORAGE_DENIED" });
  });

  test("an update installed while running reaches the instance", async () => {
    const { host, dom } = await setup();
    await host.apps.install({ files: files("com.acme.report", "0.1.0") });
    const inst = host.mount("com.acme.report", "box");
    await until(() => dom.frames.length === 1);
    const app = await dom.frames[0]!.open();
    const versions: string[] = [];
    app.onUpdate(({ version }) => void versions.push(version));
    app.ready();
    await inst.ready;
    await host.apps.install({ files: files("com.acme.report", "0.2.0") });
    await until(() => versions.length === 1);
    expect(versions).toEqual(["0.2.0"]);
  });

  test("uninstall ends the app's instances", async () => {
    const { host, dom } = await setup();
    await host.apps.install({ files: files("com.acme.report") });
    const inst = host.mount("com.acme.report", "box");
    await until(() => dom.frames.length === 1);
    await host.apps.uninstall("com.acme.report");
    expect(inst.state).toBe("terminated");
    expect(dom.frames).toHaveLength(0);
    expect(await host.apps.list()).toEqual([]);
  });

  test("without runtime options apps run on the public runtime origin", async () => {
    const win = new FakeWindow();
    const dom = fakeDom(win);
    const host = await assembleHost({ storage: "memory", logger: silent }, { window: win, dom, heartbeatMs: 0 });
    hosts.push(host);
    await host.apps.install({ files: files("com.acme.report") });
    host.mount("com.acme.report", "box");
    await until(() => dom.frames.length === 1);
    expect(dom.frames[0]!.plan.origin).toMatch(/^https:\/\/[a-z2-7]{26}\.graftrun\.top$/);
  });

  test("an app that is not installed crashes its instance", async () => {
    const { host } = await setup();
    const inst = host.mount("com.acme.nope", "box");
    await expect(inst.ready).rejects.toMatchObject({ code: "E_NOT_FOUND_APP" });
  });
});

describe("a browser that refuses the host page its storage", () => {
  // Every call on the backend throws, as Safari's storage APIs do under "Block all cookies".
  const refusing = (error: Error) =>
    new Proxy({}, { has: () => true, get: (_, k) => (k === "then" ? undefined : () => { throw error; }) });

  test("SecurityError becomes E_RUNTIME_UNSUPPORTED (storage-blocked, where host) with a hint", async () => {
    const insecure = new DOMException("The operation is insecure.", "SecurityError");
    const win = new FakeWindow();
    const made = assembleHost({ storage: refusing(insecure) as never, logger: silent }, { window: win, dom: fakeDom(win), heartbeatMs: 0 });
    const e = await made.catch((x: unknown) => x);
    expect(e).toMatchObject({ code: "E_RUNTIME_UNSUPPORTED", detail: { reason: "storage-blocked", where: "host" }, cause: insecure });
    expect((e as { hint: string }).hint).toMatch(/Block all cookies/);
  });

  test("other errors pass through", async () => {
    const other = new TypeError("broken backend");
    const win = new FakeWindow();
    await expect(assembleHost({ storage: refusing(other) as never, logger: silent }, { window: win, dom: fakeDom(win), heartbeatMs: 0 })).rejects.toBe(other);
  });
});

describe("runtime caps", () => {
  const plan = { src: "s", origin: "o", name: "n", direct: true, sandbox: "allow-scripts allow-same-origin allow-popups", allow: "clipboard-write; fullscreen 'self'" };
  test("sandbox and allow are capped by what the host lists", () => {
    expect(capPlan(plan, { sandbox: "allow-scripts allow-same-origin", allow: "fullscreen" })).toMatchObject({
      sandbox: "allow-scripts allow-same-origin",
      allow: "fullscreen 'self'",
    });
    expect(capPlan(plan, {})).toEqual(plan);
  });
});
