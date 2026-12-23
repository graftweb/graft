// The SDK facade over the real router and endpoint, with in-process windows.
import { afterEach, describe, expect, test } from "vitest";
import type { InstalledApp, Registry, RegistryEvent, Runtime, HostStorage } from "../src/deps.js";
import { FakeWindow, fakeDom, until, type Frame } from "./facade-harness.js";
import { createHostWith, type GraftHost } from "../src/host.js";
import { createRouter } from "../src/rpc/index.js";

const hostWindow = new FakeWindow();

function app(id: string, extra: Record<string, unknown> = {}, version = "1.0.0"): InstalledApp {
  return { appId: id, name: id, activeVersion: version, manifest: { id, name: id, version, ...extra } as unknown as InstalledApp["manifest"], contentHash: "h", installedAt: 0, size: 1 };
}

let frames: Frame[] = [];
let hosts: GraftHost[] = [];
const subs = new Set<(e: RegistryEvent) => void>();

async function setup(apps: InstalledApp[]) {
  const byId = new Map(apps.map((a) => [a.appId, a]));
  const registry = {
    list: async () => [...byId.values()],
    get: async (id: string) => byId.get(id),
    subscribe: (fn: (e: RegistryEvent) => void) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  } as unknown as Registry;
  const runtime: Runtime = {
    plan: async (a, o) => ({
      src: "https://" + a.appId + ".run.example" + o.route,
      origin: "https://" + a.appId.replace(/\./g, "") + ".run.example",
      sandbox: "allow-scripts allow-same-origin",
      allow: "",
      name: "graft:" + o.instanceId,
      direct: true,
    }),
    prewarm: async () => {},
  };
  const dom = fakeDom(hostWindow);
  frames = dom.frames;
  const host = await createHostWith(
    { runtime: { origin: "https://{app}.run.example" }, name: "Acme ERP", logger: { debug() {}, info() {}, warn() {}, error() {} } },
    {
      router: (o) => createRouter({ window: hostWindow, policy: o.policy, debug: o.debug, logger: o.logger, onDemand: o.onDemand, heartbeatMs: 0 }),
      registry,
      runtime,
      storage: { usage: async () => ({}) } as unknown as HostStorage,
      dom,
    },
  );
  hosts.push(host);
  return host;
}

const lastFrame = () => frames[frames.length - 1]!;

afterEach(async () => {
  for (const h of hosts) await h.dispose();
  hosts = [];
  frames = [];
  subs.clear();
});

describe("facade over the real router", () => {
  test("mount, context, calls both ways, ready", async () => {
    const host = await setup([app("com.acme.report")]);
    host.expose("erp.getOrder", (id: string, ctx: { caller: { kind: string; appId?: string } }) => ({ id, by: ctx.caller.appId }));
    const inst = host.mount("com.acme.report", "box", { params: { orderId: "42" }, route: "/orders/42" });
    const early = inst.call("report.render", "42");
    await until(() => frames.length === 1);
    const a = await lastFrame().open();
    expect(a.context).toMatchObject({ appId: "com.acme.report", instanceId: inst.id, params: { orderId: "42" }, route: "/orders/42", host: { name: "Acme ERP" } });
    expect(inst.state).toBe("booting");
    a.expose("report.render", (id: string) => "rendered " + id);
    a.ready();
    await inst.ready;
    await expect(early).resolves.toBe("rendered 42");
    await expect(a.call("host", "erp.getOrder", "7")).resolves.toEqual({ id: "7", by: "com.acme.report" });
  });

  test("title, route and diagnostics reach the instance", async () => {
    const host = await setup([app("a.b")]);
    const inst = host.mount("a.b", "box");
    await until(() => frames.length === 1);
    const a = await lastFrame().open();
    a.ready();
    await inst.ready;
    const seen: unknown[] = [];
    inst.on("title", (t) => seen.push(["title", t]));
    inst.on("navigate", (r) => seen.push(["navigate", r]));
    a.setTitle("Orders");
    a.reportRoute("/orders");
    await until(() => seen.length === 2);
    expect(seen).toEqual([["title", "Orders"], ["navigate", "/orders"]]);
  });

  test("hibernate keeps the snapshot from onSuspend; resume hands it to the new document", async () => {
    const host = await setup([app("a.b")]);
    const inst = host.mount("a.b", "box");
    await until(() => frames.length === 1);
    const first = await lastFrame().open();
    first.onSuspend(() => first.setSnapshot({ draft: "hello" }));
    first.ready();
    await inst.ready;
    await inst.hibernate();
    expect(inst.state).toBe("hibernated");
    expect(frames).toHaveLength(0);
    await inst.resume();
    await until(() => frames.length === 1);
    const second = await lastFrame().open();
    const got: unknown[] = [];
    second.onResume((s) => got.push(s));
    second.ready();
    await inst.ready;
    await until(() => got.length === 1);
    expect(got).toEqual([{ draft: "hello" }]);
  });

  test("navigate in place through the app's router hook", async () => {
    const host = await setup([app("a.b")]);
    const inst = host.mount("a.b", "box");
    await until(() => frames.length === 1);
    const a = await lastFrame().open();
    const routes: string[] = [];
    a.onNavigate((r) => void routes.push(r));
    a.ready();
    await inst.ready;
    await inst.navigate("/orders/9");
    expect(routes).toEqual(["/orders/9"]);
    expect(inst.route).toBe("/orders/9");
    expect(frames).toHaveLength(1);
  });

  test("an update the app defers is not applied", async () => {
    const host = await setup([app("a.b", { update: "reload" })]);
    const inst = host.mount("a.b", "box");
    await until(() => frames.length === 1);
    const a = await lastFrame().open();
    const versions: string[] = [];
    a.onUpdate(({ version }) => {
      versions.push(version);
      return false;
    });
    a.ready();
    await inst.ready;
    for (const fn of subs) fn({ type: "updated", app: app("a.b", { update: "reload" }, "2.0.0"), previousVersion: "1.0.0" });
    await until(() => versions.length === 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(inst.state).toBe("ready");
    expect(inst.version).toBe("1.0.0");
  });

  test("app-to-app calls: the safe default and allow \"*\"", async () => {
    const host = await setup([app("com.acme.a"), app("com.acme.b")]);
    const ia = host.mount("com.acme.a", "box");
    await until(() => frames.length === 1);
    const a = await lastFrame().open();
    a.expose("a.secret", () => "s");
    a.expose("a.public", () => "p", { allow: "*" });
    a.ready();
    await ia.ready;
    const ib = host.mount("com.acme.b", "box");
    await until(() => frames.length === 2);
    const b = await lastFrame().open();
    b.ready();
    await ib.ready;
    await expect(b.call("com.acme.a", "a.public")).resolves.toBe("p");
    await expect(b.call("com.acme.a", "a.secret")).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
    await expect(host.call("com.acme.a", "a.secret")).resolves.toBe("s");
  });

  test("terminate ends the channel", async () => {
    const host = await setup([app("a.b")]);
    const inst = host.mount("a.b", "box");
    await until(() => frames.length === 1);
    const a = await lastFrame().open();
    a.ready();
    await inst.ready;
    await inst.terminate();
    expect(frames).toHaveLength(0);
    // The detached document gets no answers any more.
    await expect(a.with({ timeoutMs: 100 }).call("host", "graft.app.title", "x")).rejects.toMatchObject({ code: expect.stringMatching(/E_TIMEOUT|E_DISCONNECTED/) });
  });
});
