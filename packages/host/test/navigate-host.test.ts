// app.navigateHost and policy.onNavigateRequest: the host navigates its page when an app asks, if it will.
import { afterEach, describe, expect, test } from "vitest";
import { CAPS, isGraftError } from "@graftweb/protocol";
import { assembleHost } from "../src/create.js";
import type { Logger } from "../src/deps.js";
import type { GraftHost } from "../src/host.js";
import { FakeEnv, FakeHistory } from "./bind-fakes.js";
import type { HostPolicy, NavigateRequest } from "../src/policy.js";
import { FakeWindow, fakeDom, silent, until } from "./facade-harness.js";

const enc = new TextEncoder();
const pkg = (id: string, bindable = false) => ({
  "graft.json": enc.encode(JSON.stringify({ graft: 1, id, name: id, version: "0.1.0", entry: "/index.html", ...(bindable ? { routing: { bindable: true } } : {}) })),
  "index.html": enc.encode("<!doctype html><title>x</title>"),
});

let hosts: GraftHost[] = [];
afterEach(async () => {
  for (const h of hosts) await h.dispose();
  hosts = [];
});

async function setup(policy: HostPolicy = {}, logger: Logger = silent) {
  const win = new FakeWindow();
  const history = new FakeHistory("/crm");
  const dom = { ...fakeDom(win), bindEnv: () => new FakeEnv(() => history) };
  const host = await assembleHost({ runtime: { origin: "https://{app}.run.example" }, storage: "memory", logger, policy }, { window: win, dom, heartbeatMs: 0 });
  hosts.push(host);
  await host.apps.install({ files: pkg("com.acme.card") });
  await host.apps.install({ files: pkg("com.acme.crm", true) });
  const inst = host.mount("com.acme.card", "box");
  await until(() => dom.frames.length === 1);
  const app = await dom.frames[0]!.open();
  app.ready();
  await inst.ready;
  return { host, dom, app, inst, history };
}

const codeOf = (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => (isGraftError(e) ? e.code : String(e)));

describe("app.navigateHost", () => {
  test("without policy.onNavigateRequest: no capability, E_UNSUPPORTED_OPERATION", async () => {
    const { app, host, history } = await setup();
    expect(app.context.host.capabilities).not.toContain(CAPS.navigateHost);
    expect(await codeOf(app.navigateHost("/crm"))).toBe("E_UNSUPPORTED_OPERATION");
    expect(await codeOf(app.navigateHost({ app: "com.acme.crm", route: "/customers/42" }, { newTab: true }))).toBe("E_UNSUPPORTED_OPERATION");
    expect(host.describe().host.capabilities).toBeUndefined();
    // Nothing else happens: the host page stays where it is.
    expect(history.calls).toEqual([]);
    expect(history.current().pathname).toBe("/crm");
  });

  test("the host decides: true resolves, false refuses with E_ACCESS_DENIED", async () => {
    const asked: [NavigateRequest, unknown][] = [];
    let answer = true;
    const { app, host } = await setup({ onNavigateRequest: (req, caller) => (asked.push([req, caller]), answer) });
    expect(app.context.host.capabilities).toContain(CAPS.navigateHost);
    expect(host.describe().host.capabilities).toEqual([CAPS.navigateHost]);
    expect(host.describeForAI()).toContain("navigate-host");
    await app.navigateHost("/crm/customers/42?tab=notes", { replace: true });
    expect(asked[0]![0]).toEqual({ to: "/crm/customers/42?tab=notes", hostUrl: "/crm/customers/42?tab=notes", newTab: false, replace: true });
    expect(asked[0]![1]).toMatchObject({ kind: "app", appId: "com.acme.card" });
    answer = false;
    expect(await codeOf(app.navigateHost("/crm", { newTab: true }))).toBe("E_ACCESS_DENIED");
    expect(asked[1]![0]).toMatchObject({ newTab: true, replace: false });
  });

  test("an answer that is not a boolean refuses and is logged", async () => {
    const errors: string[] = [];
    const { app } = await setup({ onNavigateRequest: (() => "yes") as unknown as HostPolicy["onNavigateRequest"] }, { ...silent, error: (m: string) => void errors.push(m) });
    expect(await codeOf(app.navigateHost("/crm"))).toBe("E_ACCESS_DENIED");
    expect(errors).toEqual([expect.stringContaining("onNavigateRequest returned string")]);
  });

  test("the host may take its time (ask the user): no call deadline", async () => {
    const { app } = await setup({ callTimeoutMs: 50, onNavigateRequest: () => new Promise((r) => setTimeout(() => r(true), 150)) });
    expect(await codeOf(app.navigateHost("/crm"))).toBe("resolved");
  });

  test("an app's route: the URL its binding on this page maps it to, else null", async () => {
    const asked: NavigateRequest[] = [];
    const { app, host, dom, history } = await setup({ onNavigateRequest: (req) => (asked.push(req), true) });
    await app.navigateHost({ app: "com.acme.crm" });
    expect(asked[0]).toEqual({ to: { app: "com.acme.crm", route: "/" }, hostUrl: null, newTab: false, replace: false });
    const crm = host.mount("com.acme.crm", "side");
    await until(() => dom.frames.length === 2);
    await host.bindings.bind(crm, { path: "/crm", adapter: history });
    await app.navigateHost({ app: "com.acme.crm", route: "/customers/42" }, { newTab: true });
    expect(asked[1]).toEqual({ to: { app: "com.acme.crm", route: "/customers/42" }, hostUrl: "/crm/customers/42", newTab: true, replace: false });
  });

  test("anything but a host path or { app, route } is refused before the host is asked", async () => {
    const asked: NavigateRequest[] = [];
    const { app } = await setup({ onNavigateRequest: (req) => (asked.push(req), true) });
    for (const to of ["//evil.example/x", "https://evil.example/", "crm", "/a\\b", "/a\nb", { app: "com.acme.crm", route: "x" }, { route: "/" }, 42]) {
      expect(await codeOf(app.navigateHost(to as never))).toBe("E_SERIALIZE");
    }
    expect(asked).toEqual([]);
  });

  test("a policy entry that is not a function is a TypeError", async () => {
    await expect(setup({ onNavigateRequest: true as never })).rejects.toThrow(TypeError);
  });
});
