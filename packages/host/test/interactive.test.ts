// Interactive host methods: calls that wait for the user have no deadline, only cancellation.
import { afterEach, describe, expect, test } from "vitest";
import { assembleHost } from "../src/create.js";
import type { GraftHost } from "../src/host.js";
import { FakeWindow, fakeDom, silent, until } from "./facade-harness.js";
import { harness, sleep, type Harness } from "./rpc-harness.js";

let h: Harness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

describe("router", () => {
  test("a call outlives the caller's timeoutMs and the host's maxTimeoutMs", async () => {
    h = harness({ policy: { maxTimeoutMs: 50, callTimeoutMs: 50 } });
    let answer!: (v: boolean) => void;
    let deadline = 0;
    h.router.expose("erp.consent", (scope: string, ctx) => {
      deadline = ctx.deadline;
      return new Promise<string>((r) => (answer = (v) => r(scope + ":" + v)));
    }, { interactive: true });
    const a = await h.instance("com.acme.crm", "a1").open();
    const p = a.with({ timeoutMs: 30 }).call("host", "erp.consent", "crm.write");
    await sleep(120);
    answer(true);
    await expect(p).resolves.toBe("crm.write:true");
    expect(deadline).toBe(Infinity);
  });

  test("cancelling the call ends it, and the method sees its signal abort", async () => {
    h = harness();
    let aborted = false;
    h.router.expose("erp.pick", (ctx) => new Promise((_, reject) => ctx.signal.addEventListener("abort", () => ((aborted = true), reject(ctx.signal.reason)))), { interactive: true });
    const a = await h.instance("com.acme.crm", "a1").open();
    const ac = new AbortController();
    const p = a.with({ signal: ac.signal }).call("host", "erp.pick");
    await sleep(20);
    ac.abort();
    await expect(p).rejects.toMatchObject({ code: "E_ABORTED" });
    await until(() => aborted);
  });

  test("the caller's document going away ends it", async () => {
    h = harness();
    let aborted = false;
    h.router.expose("erp.pick", (ctx) => new Promise((_, reject) => ctx.signal.addEventListener("abort", () => ((aborted = true), reject(ctx.signal.reason)))), { interactive: true });
    const inst = h.instance("com.acme.crm", "a1");
    const a = await inst.open();
    void a.call("host", "erp.pick").catch(() => {});
    await sleep(20);
    h.router.detach("a1", "gone");
    await until(() => aborted);
  });

  test("other host methods keep their deadline", async () => {
    h = harness();
    h.router.expose("erp.slow", () => new Promise(() => {}));
    const a = await h.instance("com.acme.crm", "a1").open();
    await expect(a.with({ timeoutMs: 30 }).call("host", "erp.slow")).rejects.toMatchObject({ code: "E_TIMEOUT" });
  });

  test("descriptions say which methods wait for the user", () => {
    h = harness();
    h.router.expose("erp.consent", () => true, { interactive: true, description: "Ask the user" });
    h.router.expose("erp.plain", () => true);
    const d = h.router.describe({ kind: "app", appId: "com.acme.crm", instanceId: "" });
    expect(d.host.methods).toEqual([{ name: "erp.consent", description: "Ask the user", interactive: true }, { name: "erp.plain" }]);
  });
});

describe("through createHost", () => {
  let hosts: GraftHost[] = [];
  afterEach(async () => {
    for (const x of hosts) await x.dispose();
    hosts = [];
  });

  test("a consent dialog longer than the call's timeoutMs answers the call", async () => {
    const win = new FakeWindow();
    const dom = fakeDom(win);
    const host = await assembleHost({ runtime: { origin: "https://{app}.run.example" }, storage: "memory", logger: silent } as never, { window: win, dom, heartbeatMs: 0 });
    hosts.push(host);
    const enc = new TextEncoder();
    const id = "com.acme.crm";
    await host.apps.install({ files: { "graft.json": enc.encode(JSON.stringify({ graft: 1, id, name: id, version: "0.1.0", entry: "/index.html" })), "index.html": enc.encode("<!doctype html>") } });
    let resolveDialog!: (v: boolean) => void;
    host.expose("erp.perm.request", () => new Promise<boolean>((r) => (resolveDialog = r)), { interactive: true });
    const inst = host.mount(id, "box");
    await until(() => dom.frames.length > 0);
    const app = await dom.frames[0]!.open();
    app.ready();
    await inst.ready;
    const p = app.with({ timeoutMs: 50 }).call("host", "erp.perm.request", ["crm.write"]);
    await sleep(150);
    resolveDialog(true);
    await expect(p).resolves.toBe(true);
  });
});
