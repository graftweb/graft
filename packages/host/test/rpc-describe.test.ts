import { afterEach, expect, test } from "vitest";
import { defineContract, describeToMarkdown, method, type CapabilityDescription } from "@graftweb/protocol";
import { harness, sleep, type Harness } from "./rpc-harness.js";

let h: Harness;
afterEach(() => h?.close());

const orderSchema = { params: [{ title: "id", type: "string" }], returns: { title: "Order", type: "object" } };

test("graft.describe: what the caller may call and subscribe to", async () => {
  h = harness({ name: "Acme ERP" });
  h.router.expose("erp.getOrder", (id: string) => ({ id }), { description: "One order by id", schema: orderSchema });
  h.router.expose("erp.secret", () => 1, { allow: ["com.acme.*"] });
  h.router.expose("graft.boot.status", () => 1, { loader: true });
  h.router.defineEvent("erp.orderChanged", { description: "An order changed" });
  h.router.defineEvent("erp.internal", { allow: ["com.acme.*"] });
  const Erp = defineContract("erp", { methods: { getOrder: method<(id: string) => { id: string }>() } });
  h.router.publishContract(Erp, { source: "export const Erp = defineContract(...)" });

  const crm = await h.instance("com.acme.crm", "b1", { version: "2.0.0" }).open();
  crm.expose("crm.private", () => 1);
  crm.expose("crm.public", () => 1, { allow: "*", description: "Anyone may call", schema: { params: [], returns: { type: "number" } } });
  crm.declareEvent("crm.saved", { allow: "*", description: "A contact was saved" });
  crm.declareEvent("crm.check", { await: true, cancelable: true });
  const other = await h.instance("org.other", "o1").open();
  await sleep(10);

  const d = (await other.call("host", "graft.describe")) as CapabilityDescription;
  expect(d.for).toEqual({ kind: "app", appId: "org.other" });
  expect(d.host.name).toBe("Acme ERP");
  expect(d.host.methods).toEqual([{ name: "erp.getOrder", description: "One order by id", schema: orderSchema }]);
  expect(d.host.events.map((e) => e.name)).toEqual(["erp.orderChanged"]);
  expect(d.apps.map((a) => a.appId)).toEqual(["com.acme.crm"]); // not itself
  const app = d.apps[0]!;
  expect(app).toMatchObject({ version: "2.0.0", instances: 1 });
  expect(app.methods).toEqual([{ name: "crm.public", description: "Anyone may call", schema: { params: [], returns: { type: "number" } } }]);
  expect(app.events).toEqual([{ name: "crm.saved", await: false, cancelable: false, description: "A contact was saved" }]);
  expect(d.contracts).toEqual([{ namespace: "erp", methods: ["erp.getOrder"], events: [], source: "export const Erp = defineContract(...)" }]);

  // An app of the same publisher sees what its allow lists open to it.
  const report = await h.instance("com.acme.report", "r1").open();
  const d2 = (await report.call("host", "graft.describe")) as CapabilityDescription;
  expect(d2.host.methods.map((m) => m.name)).toEqual(["erp.getOrder", "erp.secret"]);
  expect(d2.host.events.map((e) => e.name)).toEqual(["erp.internal", "erp.orderChanged"]);

  // The host sees everything, allow lists included.
  const all = h.router.describe();
  expect(all.host.methods.find((m) => m.name === "erp.secret")?.allow).toEqual(["com.acme.*"]);
  const crmForHost = all.apps.find((a) => a.appId === "com.acme.crm")!;
  expect(crmForHost.methods.map((m) => m.name)).toEqual(["crm.private", "crm.public"]);
  expect(crmForHost.events.map((e) => e.name)).toEqual(["crm.check", "crm.saved"]);
  expect(all.host.methods.some((m) => m.name.startsWith("graft."))).toBe(false);
});

test("describeToMarkdown renders calls, subscriptions and schemas", async () => {
  h = harness({ name: "Acme ERP" });
  h.router.expose("erp.getOrder", () => 1, { description: "One order by id", schema: orderSchema });
  h.router.defineEvent("erp.beforeDelete", { await: true, cancelable: true, description: "Veto a deletion", schema: { payload: { type: "object" } } });
  const crm = await h.instance("com.acme.crm", "b1").open();
  crm.expose("crm.count", () => 1, { allow: "*" });
  await sleep(10);
  const md = describeToMarkdown(h.router.describe({ kind: "app", appId: "org.other", instanceId: "" }));
  expect(md).toContain("# Capabilities of Acme ERP");
  expect(md).toContain("`erp.getOrder(id: string): Order` — One order by id");
  expect(md).toContain('await app.call("host", "erp.getOrder", …)');
  expect(md).toContain("`erp.beforeDelete` (awaited, cancelable) — Veto a deletion");
  expect(md).toContain('app.on("erp.beforeDelete", (payload, ev) => …, { from: "host" })');
  expect(md).toContain("## App `com.acme.crm`");
  expect(md).toContain('await app.call("com.acme.crm", "crm.count", …)');
  expect(md).toContain('"type": "object"');
});

test("graft.describe can be turned off", async () => {
  h = harness({ describe: false });
  const app = await h.instance("com.acme.crm", "b1").open();
  await expect(app.call("host", "graft.describe")).rejects.toMatchObject({ code: "E_NOT_FOUND_METHOD" });
});

test("inspect lists registrations; tap summarizes messages without payloads", async () => {
  h = harness();
  h.router.expose("erp.getOrder", () => 1, { allow: ["com.acme.*"] });
  h.router.defineEvent("erp.changed", { await: true });
  h.router.on("crm.*", () => {}, { from: "com.acme.crm", priority: 3 });
  const trace: { dir: string; t: string; name?: string; target?: string; code?: string; batch?: number }[] = [];
  const off = h.router.tap((e) => trace.push(e));
  const crm = await h.instance("com.acme.crm", "b1").open();
  crm.expose("crm.count", () => 1, { allow: "*", instances: "any" });
  crm.declareEvent("crm.saved", { allow: "*" });
  await crm.on("erp.changed", () => {}, { from: "host", filter: { x: 1 } }).subscribed;
  await crm.call("host", "erp.getOrder", { secret: "payload" });
  await crm.call("host", "erp.nope").catch(() => {});
  await sleep(10);
  const i = h.router.inspect();
  expect(i.host.methods).toEqual(expect.arrayContaining([{ name: "erp.getOrder", allow: ["com.acme.*"] }]));
  expect(i.host.events).toEqual([{ name: "erp.changed", await: true }]);
  expect(i.host.subscriptions).toEqual([{ pattern: "crm.*", from: "com.acme.crm", priority: 3 }]);
  const b1 = i.instances.find((x) => x.instanceId === "b1")!;
  expect(b1).toMatchObject({ appId: "com.acme.crm", docSeq: 1, methods: [{ name: "crm.count", allow: "*", instances: "any" }], events: [{ name: "crm.saved", allow: "*" }] });
  expect(b1.subscriptions).toEqual([{ pattern: "erp.changed", from: "host", priority: 0, filter: true }]);
  expect(b1.interest).toEqual(["crm.*"]);
  expect(trace.some((e) => e.dir === "in" && e.t === "call" && e.name === "erp.getOrder" && e.target === "host")).toBe(true);
  expect(trace.some((e) => e.dir === "out" && e.t === "err" && e.code === "E_NOT_FOUND_METHOD")).toBe(true);
  expect(trace.some((e) => e.dir === "out" && e.t === "ready")).toBe(true);
  expect(JSON.stringify(trace)).not.toContain("secret");
  off();
  const n = trace.length;
  await crm.call("host", "erp.getOrder");
  expect(trace.length).toBe(n);
});
