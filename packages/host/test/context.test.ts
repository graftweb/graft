// What apps see of the host's context: user (display fields only) and timeZone, besides locale and theme.
import { afterEach, describe, expect, test } from "vitest";
import { assembleHost } from "../src/create.js";
import type { CreateHostOptions, GraftHost } from "../src/host.js";
import { FakeWindow, fakeDom, silent, until } from "./facade-harness.js";

const enc = new TextEncoder();
const files = (id: string) => ({
  "graft.json": enc.encode(JSON.stringify({ graft: 1, id, name: id, version: "0.1.0", entry: "/index.html" })),
  "index.html": enc.encode("<!doctype html><title>x</title>"),
});

let hosts: GraftHost[] = [];
afterEach(async () => {
  for (const h of hosts) await h.dispose();
  hosts = [];
});

async function setup(options: Partial<CreateHostOptions> = {}) {
  const win = new FakeWindow();
  const dom = fakeDom(win);
  const host = await assembleHost(
    { runtime: { origin: "https://{app}.run.example" }, storage: "memory", name: "ERP", logger: silent, ...options },
    { window: win, dom, heartbeatMs: 0 },
  );
  hosts.push(host);
  return host;
}

describe("context.user and context.timeZone", () => {
  test("apps see the user's display fields and the time zone; setContext changes them", async () => {
    const win = new FakeWindow();
    const dom = fakeDom(win);
    const host = await assembleHost(
      {
        runtime: { origin: "https://{app}.run.example" },
        storage: "memory",
        logger: silent,
        user: { id: "u1", displayName: "Ada", avatar: "https://erp.example/a.png", token: "secret" } as never,
        timeZone: "Asia/Shanghai",
      },
      { window: win, dom, heartbeatMs: 0 },
    );
    hosts.push(host);
    await host.apps.install({ files: files("com.acme.report") });
    const inst = host.mount("com.acme.report", "box");
    await until(() => dom.frames.length === 1);
    const app = await dom.frames[0]!.open();
    app.ready();
    await inst.ready;
    expect(app.context.user).toEqual({ id: "u1", displayName: "Ada", avatar: "https://erp.example/a.png" });
    expect(app.context.timeZone).toBe("Asia/Shanghai");

    const seen: unknown[] = [];
    app.onContext((c) => seen.push([c.user?.displayName ?? null, c.timeZone]));
    host.setContext({ user: { id: "u2", displayName: "Grace" }, timeZone: "Europe/Paris" });
    host.setContext({ user: null });
    await until(() => seen.length === 2);
    expect(seen).toEqual([["Grace", "Europe/Paris"], [null, "Europe/Paris"]]);
  });

  test("a user without id and displayName, or a time zone that is not one, is refused", async () => {
    const host = await setup();
    expect(() => host.setContext({ user: { id: "u1" } as never })).toThrow(TypeError);
    expect(() => host.setContext({ user: { id: "u1", displayName: "Ada", avatar: 3 } as never })).toThrow(TypeError);
    expect(() => host.setContext({ timeZone: "Mars/Olympus" })).toThrow(RangeError);
    expect(() => host.setContext({ timeZone: "" })).toThrow(RangeError);
    await expect(setup({ timeZone: "nowhere" })).rejects.toThrow(RangeError);
    host.setContext({ timeZone: "UTC" });
  });
});
