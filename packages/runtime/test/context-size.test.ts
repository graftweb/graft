// @vitest-environment happy-dom
// context.js reports the document's height when the host sizes the frame to it (MountOptions.autoHeight).
import { afterEach, beforeEach, expect, test, vi } from "vitest";

let observed: (() => void)[] = [];
let posted: [unknown, string][] = [];
let height = 100;

beforeEach(() => {
  vi.resetModules();
  observed = [];
  posted = [];
  height = 100;
  vi.stubGlobal("ResizeObserver", class {
    constructor(readonly fn: () => void) {}
    observe() {
      observed.push(this.fn);
    }
  });
  Object.defineProperty(window, "parent", { value: { postMessage: (m: unknown, t: string) => posted.push([m, t]) }, configurable: true });
  document.documentElement.getBoundingClientRect = () => ({ height }) as DOMRect;
});
afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(location, "ancestorOrigins");
});

const resize = (h: number) => {
  height = h;
  for (const fn of observed) fn();
};
const stop = () => (globalThis as unknown as { __graftContext: { stopSize(): void } }).__graftContext.stopSize();

test("to the parent's origin, when it changed, until the SDK takes over", async () => {
  Object.defineProperty(location, "ancestorOrigins", { value: ["https://erp.example"], configurable: true });
  window.name = 'graft:com.acme.x\n{"ctx":{"size":true}}';
  await import("../src/context.js");
  resize(240.4);
  resize(240.2);
  resize(300);
  expect(posted).toEqual([
    [{ graft: "size", height: 241 }, "https://erp.example"],
    [{ graft: "size", height: 300 }, "https://erp.example"],
  ]);
  stop();
  resize(500);
  expect(posted).toHaveLength(2);
});

test("without ancestor origins, to the runtime's host origins", async () => {
  vi.stubGlobal("fetch", async () => ({ json: async () => ({ hostOrigins: ["https://a.example", "https://b.example"] }) }));
  window.name = 'graft:com.acme.x\n{"ctx":{"size":true}}';
  await import("../src/context.js");
  // Sent once the host origins are known; the browser drops a message to an origin that is not the parent's.
  await vi.waitFor(() => expect(posted).toHaveLength(2));
  resize(120);
  expect(posted).toEqual([
    [{ graft: "size", height: 100 }, "https://a.example"],
    [{ graft: "size", height: 100 }, "https://b.example"],
    [{ graft: "size", height: 120 }, "https://a.example"],
    [{ graft: "size", height: 120 }, "https://b.example"],
  ]);
});

test("nothing when the host does not ask for it", async () => {
  Object.defineProperty(location, "ancestorOrigins", { value: ["https://erp.example"], configurable: true });
  window.name = 'graft:com.acme.x\n{"ctx":{"theme":"dark"}}';
  await import("../src/context.js");
  expect(observed).toHaveLength(0);
});
