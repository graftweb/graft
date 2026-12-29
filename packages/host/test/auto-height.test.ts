// MountOptions.autoHeight: the frame follows the height the app's document reports, within bounds and limited in rate.
import { afterEach, describe, expect, test } from "vitest";
import { readFrameContext } from "@graftweb/protocol";
import { assembleHost } from "../src/create.js";
import type { GraftHost, MountOptions } from "../src/host.js";
import type { FrameLike, FramePlan } from "../src/deps.js";
import type { FrameAttributes } from "../src/instance.js";
import { FakeWindow, fakeDom, silent, until, type Frame } from "./facade-harness.js";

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

async function setup() {
  const win = new FakeWindow();
  const base = fakeDom(win);
  const attrs: FrameAttributes[] = [];
  const heights: string[] = [];
  const set: FrameAttributes[] = [];
  const dom = {
    ...base,
    createFrame: (plan: FramePlan, a: FrameAttributes) => {
      attrs.push(a);
      return base.createFrame(plan, a);
    },
    setStyle: (_f: FrameLike, p: string, v: string) => void (p === "height" && heights.push(v)),
    setAttributes: (_f: FrameLike, a: FrameAttributes) => void set.push(a),
  };
  const host = await assembleHost({ runtime: { origin: "https://{app}.run.example" }, storage: "memory", logger: silent }, { window: win, dom, heartbeatMs: 0 });
  hosts.push(host);
  await host.apps.install({ files });
  const mount = async (opts: MountOptions) => {
    const inst = host.mount("com.acme.card", "box", opts);
    await until(() => base.frames.length === 1);
    return { inst, frame: base.frames[0]! };
  };
  return { host, mount, attrs, heights, set };
}

const nameOf = (f: Frame) => (f as unknown as { name?: string }).name ?? f.plan.name;
/** What context.js sends: a window-level message from the frame's document. */
const report = (f: Frame, height: unknown) => f.parent.postMessage({ graft: "size", height }, "*");
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe("autoHeight", () => {
  test("the frame name asks the document for its height; without autoHeight it does not", async () => {
    const a = await setup();
    const { frame } = await a.mount({ autoHeight: true });
    expect(readFrameContext(nameOf(frame))).toEqual({ size: true });
    const b = await setup();
    const other = await b.mount({});
    expect(readFrameContext(nameOf(other.frame))).toBeNull();
    report(other.frame, 300);
    await tick();
    expect(b.heights).toEqual([]);
  });

  test("reported heights are clamped to [min, max] and rounded up", async () => {
    const { mount, heights } = await setup();
    const { frame } = await mount({ autoHeight: { min: 100, max: 400 } });
    report(frame, 20);
    await until(() => heights.length === 1);
    await tick(60);
    report(frame, 9000);
    await until(() => heights.length === 2);
    await tick(60);
    report(frame, 250.2);
    await until(() => heights.length === 3);
    expect(heights).toEqual(["100px", "400px", "251px"]);
  });

  test("at most one change per interval: the last report in between comes after it", async () => {
    const { mount, heights } = await setup();
    const { frame } = await mount({ autoHeight: true });
    for (const h of [100, 110, 120, 130]) report(frame, h);
    report(frame, "tall"); // not a size message
    await until(() => heights.length === 1);
    expect(heights).toEqual(["100px"]);
    await until(() => heights.length === 2);
    expect(heights).toEqual(["100px", "130px"]);
    await tick(80);
    expect(heights).toHaveLength(2);
  });

  test("app.reportSize goes through the channel; a resumed frame keeps the height", async () => {
    const { mount, heights, attrs } = await setup();
    const { inst, frame } = await mount({ autoHeight: { max: 500 } });
    const app = await frame.open();
    app.ready();
    await inst.ready;
    const stopped: unknown[] = [];
    (globalThis as { __graftContext?: unknown }).__graftContext = { apply() {}, stopSize: () => stopped.push(true) };
    app.reportSize(320);
    delete (globalThis as { __graftContext?: unknown }).__graftContext;
    expect(stopped).toEqual([true]); // context.js reports no more
    await until(() => heights.length === 1);
    expect(heights).toEqual(["320px"]);
    await inst.hibernate();
    void inst.resume();
    await until(() => attrs.length === 2);
    expect(attrs[1]!.style).toEqual({ height: "320px" });
  });

  test("new frame attributes keep the height", async () => {
    const { mount, heights, set } = await setup();
    const { inst, frame } = await mount({ autoHeight: true });
    report(frame, 240);
    await until(() => heights.length === 1);
    inst.setFrameAttributes({ className: "card" });
    expect(set.at(-1)).toMatchObject({ className: "card", style: { height: "240px" } });
  });

  test("bad bounds are a TypeError", async () => {
    const { host } = await setup();
    expect(() => host.mount("com.acme.card", "box", { autoHeight: { min: 300, max: 200 } })).toThrow(TypeError);
    expect(() => host.mount("com.acme.card", "box", { autoHeight: { min: -1 } })).toThrow(TypeError);
    expect(() => host.mount("com.acme.card", "box", { autoHeight: { max: Infinity } })).toThrow(TypeError);
  });
});
