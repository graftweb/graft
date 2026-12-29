// MountOptions.frame after the mount: instance.setFrameAttributes changes the frame, and later frames keep it.
import { afterEach, expect, test } from "vitest";
import { assembleHost } from "../src/create.js";
import type { GraftHost } from "../src/host.js";
import type { FrameLike, FramePlan } from "../src/deps.js";
import type { FrameAttributes } from "../src/instance.js";
import { FakeWindow, fakeDom, silent, until } from "./facade-harness.js";

const enc = new TextEncoder();
const files = {
  "graft.json": enc.encode(JSON.stringify({ graft: 1, id: "com.acme.report", name: "Report", version: "0.1.0", entry: "/index.html" })),
  "index.html": enc.encode("<!doctype html><title>x</title>"),
};

let hosts: GraftHost[] = [];
afterEach(async () => {
  for (const h of hosts) await h.dispose();
  hosts = [];
});

test("setFrameAttributes applies to the current frame and to frames made later", async () => {
  const win = new FakeWindow();
  const base = fakeDom(win);
  const made: FrameAttributes[] = [];
  const set: [FrameLike, FrameAttributes][] = [];
  const dom = {
    ...base,
    createFrame: (plan: FramePlan, a: FrameAttributes) => (made.push(a), base.createFrame(plan, a)),
    setAttributes: (f: FrameLike, a: FrameAttributes) => void set.push([f, a]),
  };
  const host = await assembleHost({ runtime: { origin: "https://{app}.run.example" }, storage: "memory", logger: silent }, { window: win, dom, heartbeatMs: 0 });
  hosts.push(host);
  await host.apps.install({ files });
  const inst = host.mount("com.acme.report", "box", { frame: { className: "card" } });
  await until(() => base.frames.length === 1);
  expect(made[0]).toEqual({ className: "card", title: "Report" });

  inst.setFrameAttributes({ className: "card dark", style: { "color-scheme": "dark" } });
  expect(inst.frameAttributes).toEqual({ className: "card dark", style: { "color-scheme": "dark" } });
  expect(set).toEqual([[base.frames[0], { className: "card dark", style: { "color-scheme": "dark" }, title: "Report" }]]);

  const app = await base.frames[0]!.open();
  app.ready();
  await inst.ready;
  await inst.hibernate();
  await inst.resume("box");
  await until(() => made.length === 2);
  expect(made[1]).toEqual({ className: "card dark", style: { "color-scheme": "dark" }, title: "Report" });
});
