// The graft.ui contract: a host offers its toast, confirm, prompt and shortcut; apps find them in their capabilities.
import { afterEach, describe, expect, test } from "vitest";
import { graftUi, isGraftError } from "@graftweb/protocol";
import { assembleHost } from "../src/create.js";
import type { GraftHost } from "../src/host.js";
import type { HostPolicy } from "../src/policy.js";
import { forwardShortcuts, hostUi, normalizeShortcut } from "../../app/src/ui.js";
import { FakeWindow, fakeDom, silent, until } from "./facade-harness.js";

const enc = new TextEncoder();
const files = {
  "graft.json": enc.encode(JSON.stringify({ graft: 1, id: "com.acme.card", name: "Card", version: "0.1.0", entry: "/index.html" })),
  "index.html": enc.encode("<!doctype html><title>x</title>"),
};

let hosts: GraftHost[] = [];
afterEach(async () => {
  for (const h of hosts) await h.dispose();
  hosts = [];
});

async function setup(offer: (host: GraftHost) => void = () => {}, policy: HostPolicy = {}) {
  const win = new FakeWindow();
  const dom = fakeDom(win);
  const host = await assembleHost({ runtime: { origin: "https://{app}.run.example" }, storage: "memory", logger: silent, policy }, { window: win, dom, heartbeatMs: 0 });
  hosts.push(host);
  await host.apps.install({ files });
  offer(host);
  const inst = host.mount("com.acme.card", "box");
  await until(() => dom.frames.length === 1);
  const app = await dom.frames[0]!.open();
  app.ready();
  await inst.ready;
  return { host, app };
}

const codeOf = (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => (isGraftError(e) ? e.code : String(e)));

describe("graft.ui", () => {
  test("a host that offers none: no capability, nothing described", async () => {
    const { app, host } = await setup();
    const ui = hostUi(app);
    expect(["toast", "confirm", "prompt", "shortcut"].map((m) => ui.has(m as "toast"))).toEqual([false, false, false, false]);
    // Each call fails at once with the same error, interactive ones too: nothing waits for a user.
    expect(await Promise.all([ui.toast("hi"), ui.confirm("Sure?"), ui.prompt("Name?"), ui.shortcut("Mod+K")].map(codeOf))).toEqual(Array(4).fill("E_NOT_FOUND_METHOD"));
    expect(host.describe({ forApp: "com.acme.card" }).host.methods.map((m) => m.name)).toEqual([]);
  });

  test("the host implements the contract: capabilities, descriptions, calls with the caller", async () => {
    const seen: unknown[][] = [];
    const { app, host } = await setup((h) => {
      h.expose(graftUi, {
        toast: (message, opts, ctx) => void seen.push(["toast", message, opts, ctx.caller.kind]),
        confirm: (message, opts) => (seen.push(["confirm", message, opts]), true),
        prompt: (message) => (seen.push(["prompt", message]), "Ada"),
        shortcut: (keys) => void seen.push(["shortcut", keys]),
      });
    });
    expect(app.context.host.capabilities).toEqual(expect.arrayContaining(["graft.ui.confirm", "graft.ui.prompt", "graft.ui.shortcut", "graft.ui.toast"]));
    const d = host.describe({ forApp: "com.acme.card" });
    expect(d.host.capabilities).toEqual(["graft.ui.confirm", "graft.ui.prompt", "graft.ui.shortcut", "graft.ui.toast"]);
    expect(d.host.methods.find((m) => m.name === "graft.ui.confirm")).toMatchObject({ interactive: true, description: expect.any(String) });
    expect(host.describeForAI({ forApp: "com.acme.card" })).toContain("graft.ui.toast");
    const ui = hostUi(app);
    expect(ui.has("confirm")).toBe(true);
    await ui.toast("Saved", { kind: "success" });
    expect(await ui.confirm("Delete the order?", { destructive: true })).toBe(true);
    expect(await ui.prompt("Name?")).toBe("Ada");
    expect(seen).toEqual([
      ["toast", "Saved", { kind: "success" }, "app"],
      ["confirm", "Delete the order?", { destructive: true }],
      ["prompt", "Name?"],
    ]);
  });

  test("confirm and prompt wait for the user: no call deadline", async () => {
    const { app } = await setup(
      (h) => void h.expose("graft.ui.confirm", () => new Promise((r) => setTimeout(() => r(false), 150)), { interactive: true }),
      { callTimeoutMs: 50 },
    );
    const ui = hostUi(app);
    expect([ui.has("confirm"), ui.has("toast")]).toEqual([true, false]);
    expect(await ui.confirm("Leave?")).toBe(false);
  });

  test("forwardShortcuts: listed combinations the app did not handle go to the host", async () => {
    const keys: string[] = [];
    const { app } = await setup((h) => void h.expose("graft.ui.shortcut", (k: string) => void keys.push(k)));
    const listeners = new Set<(e: Event) => void>();
    const target = { addEventListener: (_t: string, l: (e: Event) => void) => void listeners.add(l), removeEventListener: (_t: string, l: (e: Event) => void) => void listeners.delete(l) };
    const press = (init: Partial<KeyboardEvent>) => {
      const e = { key: "", code: "", ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, defaultPrevented: false, isComposing: false, repeat: false, ...init, preventDefault() { e.defaultPrevented = true; } };
      for (const l of listeners) l(e as unknown as Event);
      return e.defaultPrevented;
    };
    const stop = forwardShortcuts(app, ["Mod+K", "shift+?", "Escape"], target as never);
    const apple = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform ?? "");
    expect(press({ key: "k", code: "KeyK", [apple ? "metaKey" : "ctrlKey"]: true })).toBe(true);
    expect(press({ key: "?", code: "Slash", shiftKey: true })).toBe(true);
    expect(press({ key: "Escape", code: "Escape", defaultPrevented: true })).toBe(true); // the app handled it
    expect(press({ key: "j", code: "KeyJ", ctrlKey: true })).toBe(false); // not listed
    await until(() => keys.length === 2);
    expect(keys).toEqual(["Mod+K", "shift+?"]);
    stop();
    expect(listeners.size).toBe(0);
  });

  test("forwardShortcuts leaves every key alone and calls nothing when the host does not offer graft.ui.shortcut", async () => {
    const { app } = await setup();
    const calls: unknown[][] = [];
    const watched = { context: app.context, remote: app.remote.bind(app), call: (...a: unknown[]) => (calls.push(a), Promise.resolve()) } as unknown as typeof app;
    let added: ((e: Event) => void) | undefined;
    forwardShortcuts(watched, ["Escape", "Mod+K"], { addEventListener: (_t: string, l: (e: Event) => void) => void (added = l), removeEventListener() {} } as never);
    for (const init of [{ key: "Escape", code: "Escape" }, { key: "k", code: "KeyK", ctrlKey: true, metaKey: true }]) {
      let touched = false;
      const e = Object.freeze({ ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, defaultPrevented: false, isComposing: false, repeat: false, ...init, preventDefault: () => void (touched = true), stopPropagation: () => void (touched = true), stopImmediatePropagation: () => void (touched = true) });
      added!(e as unknown as Event);
      expect(touched).toBe(false);
    }
    expect(calls).toEqual([]);
  });

  test("normalizeShortcut", () => {
    expect(normalizeShortcut("cmd+shift+p")).toBe("Shift+Meta+P");
    expect(normalizeShortcut("Mod + k")).toBe("Mod+K");
    expect(normalizeShortcut("control+option+ArrowUp")).toBe("Ctrl+Alt+ArrowUp");
  });

  test("apps cannot expose graft.ui methods", async () => {
    const { app } = await setup();
    expect(() => app.expose("graft.ui.toast", () => {})).toThrow(expect.objectContaining({ code: "E_RESERVED" }));
  });
});
