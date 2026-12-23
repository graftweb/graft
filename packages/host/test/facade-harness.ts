// In-process windows and frames for tests of the SDK facade over the real router and endpoint.
import { connectEndpoint } from "../../app/src/rpc/index.js";
import { GraftApp } from "../../app/src/app.js";
import type { AppEndpoint, CreateAppStorage } from "../../app/src/deps.js";
import { createAppStorage } from "../../app/src/storage/index.js";
import type { Dom, FrameLike, FramePlan } from "../src/deps.js";

export const HOST = "https://erp.example";
type Listener = (event: MessageEvent) => void;

export class FakeWindow {
  listeners = new Set<Listener>();
  addEventListener(_t: "message", l: Listener) {
    this.listeners.add(l);
  }
  removeEventListener(_t: "message", l: Listener) {
    this.listeners.delete(l);
  }
  dispatch(data: unknown, origin: string, source: unknown, transfer: Transferable[] = []) {
    const ports = transfer.filter((t): t is MessagePort => t instanceof MessagePort);
    const cloned = structuredClone(data);
    queueMicrotask(() => {
      for (const l of [...this.listeners]) l({ data: cloned, origin, source, ports } as unknown as MessageEvent);
    });
  }
}

/** An iframe as the host and its document see it. */
export class Frame implements FrameLike {
  self = new FakeWindow();
  loads = new Set<() => void>();
  contentWindow: { postMessage(m: unknown, o: string, t?: Transferable[]): void };
  parent: { postMessage(m: unknown, o: string): void };
  container: unknown;
  constructor(
    readonly plan: FramePlan,
    hostWindow: FakeWindow,
  ) {
    this.contentWindow = {
      postMessage: (m, targetOrigin, transfer) => {
        if (targetOrigin === "*" || targetOrigin === plan.origin) this.self.dispatch(m, HOST, this.parent, transfer);
      },
    };
    this.parent = { postMessage: (m) => hostWindow.dispatch(m, plan.origin, this.contentWindow) };
  }
  addEventListener(_t: "load", l: () => void) {
    this.loads.add(l);
  }
  removeEventListener(_t: "load", l: () => void) {
    this.loads.delete(l);
  }
  /** A document in this frame connects, as @graftweb/app's connect() does. */
  async open(): Promise<GraftApp> {
    this.self = new FakeWindow();
    for (const l of this.loads) l();
    const ep = await connectEndpoint({ parent: this.parent, self: this.self, expectedHostOrigins: [HOST], timeoutMs: 2000 });
    return new GraftApp(ep as unknown as AppEndpoint, {
      autoRoute: false,
      diagnostics: false,
      loadStorage: async () => createAppStorage as unknown as CreateAppStorage,
    });
  }
}

export function fakeDom(hostWindow: FakeWindow): Dom & { frames: Frame[] } {
  const dom = {
    frames: [] as Frame[],
    createFrame: (plan: FramePlan) => {
      const f = new Frame(plan, hostWindow);
      dom.frames.push(f);
      return f;
    },
    place: (f: FrameLike, c: unknown) => void ((f as Frame).container = c),
    move: () => false,
    remove: (f: FrameLike) => {
      const i = dom.frames.indexOf(f as Frame);
      if (i >= 0) dom.frames.splice(i, 1);
    },
    isVisible: () => false,
    now: () => performance.now(),
    deviceMemory: () => 8,
  };
  return dom;
}

export const until = async (cond: () => boolean, ms = 1000) => {
  const end = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
};

export const silent = { debug() {}, info() {}, warn() {}, error() {} };
