// The grant decision at install (policy.decideGrant) and changing a grant afterwards (host.apps.grant/setGrant).
import { afterEach, describe, expect, test, vi } from "vitest";
import { assembleHost } from "../src/create.js";
import type { GraftHost } from "../src/host.js";
import { requestedGrant, type Grant } from "../src/index.js";
import { FakeWindow, fakeDom, silent, until } from "./facade-harness.js";

const enc = new TextEncoder();
const files = (id: string, extra: Record<string, unknown> = {}, version = "0.1.0") => ({
  "graft.json": enc.encode(JSON.stringify({ graft: 1, id, name: id, version, entry: "/index.html", ...extra })),
  "index.html": enc.encode("<!doctype html><title>x</title>"),
});
const ID = "com.acme.crm";
const ASKS = { permissions: { browser: ["camera", "clipboard-write"], popups: true }, csp: { "connect-src": ["https://api.acme.com", "https://evil.example"] } };

let hosts: GraftHost[] = [];
afterEach(async () => {
  for (const h of hosts) await h.dispose();
  hosts = [];
});

async function setup(policy: Record<string, unknown> = {}) {
  const win = new FakeWindow();
  const dom = fakeDom(win);
  const host = await assembleHost({ runtime: { origin: "https://{app}.run.example" }, storage: "memory", logger: silent, policy } as never, { window: win, dom, heartbeatMs: 0 });
  hosts.push(host);
  return { host, dom };
}

describe("policy.decideGrant", () => {
  test("decides at install, may be async, and sees the previous grant on update", async () => {
    const decideGrant = vi.fn(async (m: Parameters<typeof requestedGrant>[0], _previous: Grant | undefined): Promise<Grant> => {
      const g = requestedGrant(m);
      return { ...g, browser: g.browser.filter((f) => f !== "camera"), csp: { "connect-src": (g.csp["connect-src"] ?? []).filter((s) => s.endsWith(".acme.com")) } };
    });
    const { host } = await setup({ decideGrant });
    await host.apps.install({ files: files(ID, ASKS) });
    expect(decideGrant).toHaveBeenCalledTimes(1);
    expect(decideGrant.mock.calls[0]![0].id).toBe(ID);
    expect(decideGrant.mock.calls[0]![1]).toBeUndefined();
    const g = await host.apps.grant(ID);
    expect(g.browser).toEqual(["clipboard-write"]);
    expect(g.csp).toEqual({ "connect-src": ["https://api.acme.com"] });
    expect(g.popups).toBe(true);

    await host.apps.install({ files: files(ID, ASKS, "0.2.0") });
    expect(decideGrant).toHaveBeenCalledTimes(2);
    expect(decideGrant.mock.calls[1]![1]).toEqual(g);
  });

  test("the install's grant option overrides fields of the decision", async () => {
    const { host } = await setup({ decideGrant: (m: Parameters<typeof requestedGrant>[0]) => ({ ...requestedGrant(m), popups: false }) });
    await host.apps.install({ files: files(ID, ASKS) }, { grant: { browser: [] } });
    const g = await host.apps.grant(ID);
    expect(g.popups).toBe(false);
    expect(g.browser).toEqual([]);
  });

  test("a decision that is not a grant fails the install and installs nothing", async () => {
    const { host } = await setup({ decideGrant: () => ({ browser: "camera" }) });
    await expect(host.apps.install({ files: files(ID, ASKS) })).rejects.toThrow(/the decided grant/);
    expect(await host.apps.get(ID)).toBeUndefined();
  });

  test("a rejected decision fails the install", async () => {
    const { host } = await setup({ decideGrant: async () => { throw new Error("refused by the administrator"); } });
    await expect(host.apps.install({ files: files(ID, ASKS) })).rejects.toThrow(/refused by the administrator/);
    expect(await host.apps.get(ID)).toBeUndefined();
  });

  test("must be a function", async () => {
    await expect(setup({ decideGrant: true })).rejects.toThrow(/decideGrant must be a function/);
  });

  test("without one, the app gets what it asks for", async () => {
    const { host } = await setup();
    const app = await host.apps.install({ files: files(ID, ASKS) });
    expect(await host.apps.grant(ID)).toEqual(requestedGrant(app.manifest as never));
  });
});

describe("host.apps.grant / setGrant", () => {
  const frameOf = (dom: ReturnType<typeof fakeDom>) => dom.frames[dom.frames.length - 1]!.plan;

  test("grant() is a copy: changing it changes nothing", async () => {
    const { host } = await setup();
    await host.apps.install({ files: files(ID, ASKS) });
    const g = await host.apps.grant(ID);
    g.browser.length = 0;
    expect((await host.apps.grant(ID)).browser).toEqual(["camera", "clipboard-write"]);
  });

  test("setGrant applies to frames made afterwards; the running one keeps its own by default", async () => {
    const { host, dom } = await setup();
    await host.apps.install({ files: files(ID, ASKS) });
    const inst = host.mount(ID, "box");
    await until(() => dom.frames.length === 1);
    expect(frameOf(dom).allow).toContain("camera");
    expect(frameOf(dom).sandbox).toContain("allow-popups");

    const first = dom.frames[0];
    const g = await host.apps.grant(ID);
    await host.apps.setGrant(ID, { ...g, browser: ["clipboard-write"], popups: false });
    expect(dom.frames).toEqual([first]);
    expect((await host.apps.grant(ID)).browser).toEqual(["clipboard-write"]);

    await inst.reload();
    await until(() => dom.frames.length === 1 && dom.frames[0] !== first);
    expect(frameOf(dom).allow).not.toContain("camera");
    expect(frameOf(dom).sandbox).not.toContain("allow-popups");
  });

  test('reload: "running" makes the running instances\' frames again', async () => {
    const { host, dom } = await setup();
    await host.apps.install({ files: files(ID, ASKS) });
    host.mount(ID, "box");
    await until(() => dom.frames.length === 1);
    const first = dom.frames[0];
    const g = await host.apps.grant(ID);
    await host.apps.setGrant(ID, { ...g, browser: [] }, { reload: "running" });
    await until(() => dom.frames.length === 1 && dom.frames[0] !== first);
    expect(frameOf(dom).allow).not.toContain("camera");
  });

  test("checks the grant and the app", async () => {
    const { host } = await setup();
    await host.apps.install({ files: files(ID, ASKS) });
    const g = await host.apps.grant(ID);
    await expect(host.apps.setGrant(ID, { ...g, shared: [{ name: "x", access: "w" }] } as never)).rejects.toThrow(/grant\.shared/);
    await expect(host.apps.setGrant(ID, { ...g, exports: undefined } as never)).rejects.toThrow(/grant\.exports/);
    await expect(host.apps.setGrant(ID, g, { reload: "now" } as never)).rejects.toThrow(/reload/);
    await expect(host.apps.setGrant("com.acme.none", g)).rejects.toMatchObject({ code: "E_NOT_FOUND_APP" });
    await expect(host.apps.grant("com.acme.none")).rejects.toMatchObject({ code: "E_NOT_FOUND_APP" });
  });
});
