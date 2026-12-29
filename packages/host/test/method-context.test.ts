// Where a method's implementation gets the call context: after its arguments (default) or first (context: "first");
// and contract methods with args schemas, whose arguments are given up to the schemas' number.
import { afterEach, describe, expect, test } from "vitest";
import { defineContract, method, type CallContext, type ImplOf, type StandardSchemaV1 } from "@graftweb/protocol";
import { createStandaloneEndpoint } from "../../app/src/standalone.js";
import type { GraftApp } from "../../app/src/app.js";
import type { GraftHost } from "../src/host.js";
import { assembleHost } from "../src/create.js";
import { FakeWindow, fakeDom, silent, until } from "./facade-harness.js";
import { harness, type Harness } from "./rpc-harness.js";

const schema = <T>(ok: (v: unknown) => boolean): StandardSchemaV1<unknown, T> => ({
  "~standard": { version: 1, vendor: "test", validate: (v) => (ok(v) ? { value: v as T } : { issues: [{ message: "invalid" }] }) },
});
const str = schema<string>((v) => typeof v === "string");
const optNum = schema<number | undefined>((v) => v === undefined || typeof v === "number");

type Find = (q: string, limit?: number) => unknown[];
const Checked = defineContract("checked", { methods: { find: method<Find>({ args: [str, optNum] }) } });
const Plain = defineContract("plain", { methods: { find: method<Find>() } });

const who = (ctx: unknown) => (ctx as CallContext).caller.kind + ":" + ((ctx as CallContext).caller as { appId?: string }).appId;

let h: Harness;
afterEach(() => h?.close());

describe('context: "first"', () => {
  test("a host method gets ctx first, whatever the caller leaves out", async () => {
    h = harness();
    h.router.expose("t.find", (ctx: CallContext, q: string, limit?: number) => [who(ctx), q, limit ?? null], { context: "first" });
    const ep = await h.instance("com.acme.crm", "i1").open();
    await expect(ep.call("host", "t.find", "a")).resolves.toEqual(["app:com.acme.crm", "a", null]);
    await expect(ep.call("host", "t.find", "a", 5)).resolves.toEqual(["app:com.acme.crm", "a", 5]);
  });

  test("an app method, and contracts on both sides, with and without schemas", async () => {
    h = harness();
    const impl: ImplOf<typeof Plain, "first"> = { find: (ctx, q, limit) => [who(ctx), q, limit ?? null] };
    h.router.expose(Plain, impl, { context: "first" });
    h.router.expose(Checked, { find: (ctx: CallContext, q: string, limit?: number) => [who(ctx), q, limit ?? null] }, { context: "first" });
    const ep = await h.instance("com.acme.crm", "i1").open();
    ep.expose("t.find", (ctx: CallContext, q: string) => [who(ctx), q], { context: "first" });
    ep.expose(Plain, impl, { context: "first" });
    ep.ready();
    await expect(ep.call("host", "plain.find", "a")).resolves.toEqual(["app:com.acme.crm", "a", null]);
    await expect(ep.call("host", "checked.find", "a")).resolves.toEqual(["app:com.acme.crm", "a", null]);
    await expect(h.router.call("com.acme.crm", "t.find", ["b"])).resolves.toEqual(["host:undefined", "b"]);
    await expect(h.router.call("com.acme.crm", "plain.find", ["b", 2])).resolves.toEqual(["host:undefined", "b", 2]);
  });

  test("a standalone app's own methods", async () => {
    const ep = createStandaloneEndpoint({ appId: "com.acme.crm" });
    ep.expose("t.find", (ctx: CallContext, q: string) => [who(ctx), q], { context: "first" });
    ep.expose(Checked, { find: (ctx, q, limit) => [who(ctx), q, limit ?? null] }, { context: "first" });
    await expect(ep.call("com.acme.crm", "t.find", "a")).resolves.toEqual(["app:com.acme.crm", "a"]);
    await expect(ep.call("com.acme.crm", "checked.find", "a")).resolves.toEqual(["app:com.acme.crm", "a", null]);
  });
});

test("host.expose and app.expose pass the option on", async () => {
  const win = new FakeWindow();
  const dom = fakeDom(win);
  const host = await assembleHost({ runtime: { origin: "https://{app}.run.example" }, storage: "memory", logger: silent }, { window: win, dom, heartbeatMs: 0 });
  const enc = new TextEncoder();
  await host.apps.install({ files: { "graft.json": enc.encode(JSON.stringify({ graft: 1, id: "com.acme.crm", version: "1.0.0", entry: "/index.html" })), "index.html": enc.encode("x") } });
  host.expose(Checked, { find: (ctx, q, limit) => [who(ctx), q, limit ?? null] }, { context: "first" });
  host.expose("t.find", (ctx: CallContext, q: string) => [who(ctx), q], { context: "first" });
  const inst = host.mount("com.acme.crm", "box");
  await until(() => dom.frames.length === 1);
  const app = await dom.frames[0]!.open();
  app.expose(Plain, { find: (ctx, q) => [who(ctx), q] }, { context: "first" });
  app.ready();
  await inst.ready;
  await expect(app.call("host", "checked.find", "a")).resolves.toEqual(["app:com.acme.crm", "a", null]);
  await expect(app.call("host", "t.find", "b")).resolves.toEqual(["app:com.acme.crm", "b"]);
  await expect(host.call({ app: "com.acme.crm", instance: inst.id }, "plain.find", "c")).resolves.toEqual(["host:undefined", "c"]);
  await host.dispose();
});

describe("contract methods with args schemas: ctx where ImplOf puts it", () => {
  test("left-out optional arguments are given as undefined, on the host and in an app", async () => {
    h = harness();
    const impl: ImplOf<typeof Checked> = { find: (q, limit, ctx) => [q, limit ?? null, who(ctx)] };
    h.router.expose(Checked, impl);
    const ep = await h.instance("com.acme.crm", "i1").open();
    ep.expose(Checked, impl);
    ep.ready();
    await expect(ep.call("host", "checked.find", "a")).resolves.toEqual(["a", null, "app:com.acme.crm"]);
    await expect(h.router.call("com.acme.crm", "checked.find", ["a"])).resolves.toEqual(["a", null, "host:undefined"]);
  });

  test("arguments beyond the schemas are passed on, before ctx; without schemas nothing is added", async () => {
    h = harness();
    h.router.expose(Checked, { find: (...a: unknown[]) => [a.length, typeof a.at(-1)] });
    h.router.expose(Plain, { find: (...a: unknown[]) => [a.length, typeof a.at(-1)] });
    const ep = await h.instance("com.acme.crm", "i1").open();
    await expect(ep.call("host", "checked.find", "a", 1, "extra")).resolves.toEqual([4, "object"]);
    // Without schemas the number of parameters is not known: ctx comes right after what the caller sent.
    await expect(ep.call("host", "plain.find", "a")).resolves.toEqual([2, "object"]);
  });
});

test('types: with context: "first", a contract implementation takes ctx first', () => {
  const typed = (host: GraftHost, app: GraftApp) => {
    host.expose(Checked, { find: (ctx, q, limit) => [ctx.caller, q, limit] }, { context: "first" });
    app.expose(Checked, { find: (ctx, q, limit) => [ctx.deadline, q, limit] }, { context: "first" });
    app.expose(Checked, { find: (q, limit, ctx) => [q, limit, ctx.caller] });
    // @ts-expect-error ctx comes first
    host.expose(Checked, { find: (q: string) => [q] }, { context: "first" });
  };
  expect(typeof typed).toBe("function");
});
