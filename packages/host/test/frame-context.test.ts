// The theme and locale an app's document knows before it connects: the frame name and the frame's color-scheme.
import { afterEach, describe, expect, test } from "vitest";
import { readFrameContext } from "@graftweb/protocol";
import { assembleHost } from "../src/create.js";
import type { CreateHostOptions, GraftHost } from "../src/host.js";
import type { FrameLike, FramePlan } from "../src/deps.js";
import type { FrameAttributes } from "../src/instance.js";
import { FakeWindow, fakeDom, silent, until, type Frame } from "./facade-harness.js";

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
  const base = fakeDom(win);
  const attrs: FrameAttributes[] = [];
  const styles: [FrameLike, string, string][] = [];
  const updates: FrameAttributes[] = [];
  const dom = {
    ...base,
    createFrame: (plan: FramePlan, a: FrameAttributes) => {
      attrs.push(a);
      return base.createFrame(plan, a);
    },
    setStyle: (f: FrameLike, p: string, v: string) => void styles.push([f, p, v]),
    setAttributes: (_f: FrameLike, a: FrameAttributes) => void updates.push(a),
  };
  const host = await assembleHost(
    { runtime: { origin: "https://{app}.run.example" }, storage: "memory", name: "ERP", logger: silent, ...options },
    { window: win, dom, heartbeatMs: 0 },
  );
  hosts.push(host);
  await host.apps.install({ files: files("com.acme.report") });
  return { host, frames: base.frames, attrs, styles, updates };
}

const nameOf = (f: Frame) => (f as unknown as { name?: string }).name ?? f.plan.name;

describe("the host's context before the app connects", () => {
  test("the frame name carries the theme's mode and the locale, not the tokens; the frame gets a color-scheme", async () => {
    const { host, frames, attrs } = await setup({ locale: "zh-CN", theme: { mode: "dark", tokens: { "--accent": "#f00" } } });
    host.mount("com.acme.report", "box");
    await until(() => frames.length === 1);
    const name = nameOf(frames[0]!);
    expect(name.startsWith("graft:com.acme.report\n")).toBe(true);
    expect(readFrameContext(name)).toEqual({ theme: "dark", locale: "zh-CN" });
    expect(name).not.toContain("accent");
    expect(attrs[0]!.style).toEqual({ "color-scheme": "dark" });
  });

  test("without a theme or locale the frame name is as before", async () => {
    const { host, frames, attrs } = await setup();
    host.mount("com.acme.report", "box");
    await until(() => frames.length === 1);
    expect(nameOf(frames[0]!)).toBe("graft:com.acme.report");
    expect(attrs[0]!.style).toBeUndefined();
  });

  test("a locale that is not a language tag is left out", async () => {
    const { host, frames } = await setup({ locale: "en US<script>", theme: { mode: "light" } });
    host.mount("com.acme.report", "box");
    await until(() => frames.length === 1);
    expect(readFrameContext(nameOf(frames[0]!))).toEqual({ theme: "light" });
  });

  test("setContext changes the color-scheme now and the frame name for the next document", async () => {
    const { host, frames, styles } = await setup({ theme: { mode: "light" } });
    const inst = host.mount("com.acme.report", "box");
    await until(() => frames.length === 1);
    // The runtime origin's context.js, as the app SDK finds it.
    const applied: unknown[] = [];
    (globalThis as { __graftContext?: unknown }).__graftContext = { apply: (c: { theme?: { mode: string } }) => applied.push(c.theme?.mode) };
    const app = await frames[0]!.open();
    app.ready();
    await inst.ready;
    const seen: unknown[] = [];
    app.onContext((c) => seen.push(c.theme?.mode));
    host.setContext({ theme: { mode: "dark" } });
    expect(styles).toEqual([[frames[0], "color-scheme", "dark"]]);
    expect(readFrameContext(nameOf(frames[0]!))).toEqual({ theme: "dark" });
    await until(() => seen.length === 1);
    expect(seen).toEqual(["dark"]);
    expect(applied).toEqual(["light", "dark"]);
    delete (globalThis as { __graftContext?: unknown }).__graftContext;
  });

  test("a color-scheme the host set in MountOptions.frame.style stays", async () => {
    const { host, frames, attrs, styles } = await setup({ theme: { mode: "dark" } });
    host.mount("com.acme.report", "box", { frame: { style: { "color-scheme": "normal" } } });
    await until(() => frames.length === 1);
    expect(attrs[0]!.style).toEqual({ "color-scheme": "normal" });
    host.setContext({ theme: { mode: "light" } });
    expect(styles).toEqual([]);
    expect(readFrameContext(nameOf(frames[0]!))).toEqual({ theme: "light" });
  });

  test("setFrameAttributes keeps the theme's color-scheme, unless the new style has one", async () => {
    const { host, frames, updates } = await setup({ theme: { mode: "dark" } });
    const inst = host.mount("com.acme.report", "box", { frame: { className: "card" } });
    await until(() => frames.length === 1);
    inst.setFrameAttributes({ className: "card wide", style: { "border-radius": "8px" } });
    expect(updates.at(-1)).toEqual({ className: "card wide", title: "com.acme.report", style: { "border-radius": "8px", "color-scheme": "dark" } });
    inst.setFrameAttributes({ style: { "color-scheme": "normal" } });
    expect(updates.at(-1)!.style).toEqual({ "color-scheme": "normal" });
  });
});
