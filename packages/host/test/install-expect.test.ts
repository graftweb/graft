// install(source, { expect }): pin the package an install must be, and skip content that is installed already.
import { afterEach, describe, expect, test, vi } from "vitest";
import { packFiles as packResult } from "@graftweb/pack";
import { assembleHost } from "../src/create.js";
import type { GraftHost } from "../src/host.js";
import { FakeWindow, fakeDom, silent } from "./facade-harness.js";

const enc = new TextEncoder();
const files = (id: string, version = "1.0.0", body = "x") => ({
  "graft.json": enc.encode(JSON.stringify({ graft: 1, id, name: id, version, entry: "/index.html" })),
  "index.html": enc.encode("<!doctype html><title>" + body + "</title>"),
});
const ID = "com.acme.crm";
async function packFiles(f: ReturnType<typeof files>) {
  const r = await packResult(f);
  if (!r.ok) throw new Error("the test package does not pack");
  return r;
}
const URL1 = "https://catalog.example/crm-1.0.0.graft";

let hosts: GraftHost[] = [];
afterEach(async () => {
  for (const h of hosts) await h.dispose();
  hosts = [];
  vi.unstubAllGlobals();
});

async function setup() {
  const win = new FakeWindow();
  const host = await assembleHost({ runtime: { origin: "https://{app}.run.example" }, storage: "memory", logger: silent } as never, { window: win, dom: fakeDom(win), heartbeatMs: 0 });
  hosts.push(host);
  return host;
}

/** A catalog that serves these packages by URL, counting downloads. */
function serve(packages: Record<string, Uint8Array>) {
  const fetchSpy = vi.fn(async (url: string) => (packages[url] ? new Response(packages[url] as BodyInit) : new Response("", { status: 404 })));
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

describe("install({ expect })", () => {
  test("installs the package it expects", async () => {
    const pkg = await packFiles(files(ID));
    serve({ [URL1]: pkg.bytes });
    const host = await setup();
    const app = await host.apps.install({ url: URL1 }, { expect: { contentHash: pkg.index.contentHash, appId: ID, version: "1.0.0" } });
    expect(app.contentHash).toBe(pkg.index.contentHash);
  });

  test("another package fails with E_PACKAGE_MISMATCH and installs nothing", async () => {
    const approved = await packFiles(files(ID));
    const swapped = await packFiles(files(ID, "1.0.0", "evil"));
    serve({ [URL1]: swapped.bytes });
    const host = await setup();
    const e = await host.apps.install({ url: URL1 }, { expect: { contentHash: approved.index.contentHash } }).catch((x) => x);
    expect(e).toMatchObject({ code: "E_PACKAGE_MISMATCH", detail: { expected: { contentHash: approved.index.contentHash }, actual: { contentHash: swapped.index.contentHash, appId: ID, version: "1.0.0" } } });
    expect(await host.apps.get(ID)).toBeUndefined();
    expect(await host.apps.has(swapped.index.contentHash)).toBe(false);
  });

  test("appId and version are checked too", async () => {
    const pkg = await packFiles(files(ID));
    const host = await setup();
    await expect(host.apps.install(pkg.bytes, { expect: { contentHash: pkg.index.contentHash, appId: "com.acme.other" } })).rejects.toMatchObject({ code: "E_PACKAGE_MISMATCH" });
    await expect(host.apps.install(pkg.bytes, { expect: { contentHash: pkg.index.contentHash, version: "2.0.0" } })).rejects.toMatchObject({ code: "E_PACKAGE_MISMATCH" });
    expect(await host.apps.get(ID)).toBeUndefined();
  });

  test("content installed already is not downloaded again", async () => {
    const pkg = await packFiles(files(ID));
    const fetchSpy = serve({ [URL1]: pkg.bytes });
    const host = await setup();
    const changes: string[] = [];
    host.onLifecycle("installed", () => changes.push("installed"));
    host.onLifecycle("updated", () => changes.push("updated"));
    const opts = { expect: { contentHash: pkg.index.contentHash } };
    await host.apps.install({ url: URL1 }, opts);
    const again = await host.apps.install({ url: URL1 }, opts);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(again.contentHash).toBe(pkg.index.contentHash);
    expect(changes).toEqual(["installed"]);
  });

  test("an installed version that is not active becomes active, still without a download", async () => {
    const v1 = await packFiles(files(ID, "1.0.0"));
    const v2 = await packFiles(files(ID, "2.0.0"));
    const fetchSpy = serve({ [URL1]: v1.bytes });
    const host = await setup();
    await host.apps.install(v1.bytes);
    await host.apps.install(v2.bytes);
    expect((await host.apps.get(ID))!.activeVersion).toBe("2.0.0");
    const back = await host.apps.install({ url: URL1 }, { expect: { contentHash: v1.index.contentHash } });
    expect(back.activeVersion).toBe("1.0.0");
    expect(fetchSpy).not.toHaveBeenCalled();
    await host.apps.install({ url: URL1 }, { expect: { contentHash: v2.index.contentHash }, activate: false });
    expect((await host.apps.get(ID))!.activeVersion).toBe("1.0.0");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("an expectation that names no content hash is refused", async () => {
    const pkg = await packFiles(files(ID));
    const host = await setup();
    await expect(host.apps.install(pkg.bytes, { expect: { contentHash: "deadbeef" } })).rejects.toThrow(TypeError);
    await expect(host.apps.install(pkg.bytes, { expect: { appId: ID } } as never)).rejects.toThrow(TypeError);
  });

  test("a draft is checked against the package as it came", async () => {
    const pkg = await packFiles(files(ID));
    const host = await setup();
    const draft = await host.apps.install(pkg.bytes, { draft: true, expect: { contentHash: pkg.index.contentHash } });
    expect(draft.appId).toBe(ID + "--draft-1");
    const other = await packFiles(files(ID, "1.0.0", "other"));
    await expect(host.apps.install(other.bytes, { draft: true, expect: { contentHash: pkg.index.contentHash } })).rejects.toMatchObject({ code: "E_PACKAGE_MISMATCH" });
  });
});

describe("host.apps.has", () => {
  test("tells whether a content hash is installed", async () => {
    const v1 = await packFiles(files(ID, "1.0.0"));
    const host = await setup();
    expect(await host.apps.has(v1.index.contentHash)).toBe(false);
    await host.apps.install(v1.bytes);
    expect(await host.apps.has(v1.index.contentHash)).toBe(true);
    await host.apps.uninstall(ID);
    expect(await host.apps.has(v1.index.contentHash)).toBe(false);
    expect(await host.apps.has("not a hash")).toBe(false);
  });
});
