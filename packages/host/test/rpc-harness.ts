/**
 * An in-process stand-in for a host page and its app iframes: fake windows that route
 * postMessage between the host router and app endpoints, over real MessageChannels.
 */
import { connectEndpoint, connectPort, type Endpoint } from "../../app/src/rpc/index.js";
import { createRouter, type Router, type RouterOptions } from "../src/rpc/index.js";

export const HOST_ORIGIN = "https://erp.example";

type Listener = (event: MessageEvent) => void;

class FakeWindow {
  private readonly listeners = new Set<Listener>();
  addEventListener(_type: "message", l: Listener): void {
    this.listeners.add(l);
  }
  removeEventListener(_type: "message", l: Listener): void {
    this.listeners.delete(l);
  }
  dispatch(data: unknown, origin: string, source: unknown, transfer: Transferable[] = []): void {
    const ports = transfer.filter((t): t is MessagePort => t instanceof MessagePort);
    const cloned = structuredClone(data);
    queueMicrotask(() => {
      for (const l of [...this.listeners]) l({ data: cloned, origin, source, ports } as unknown as MessageEvent);
    });
  }
}

export class FakeFrame {
  private readonly listeners = new Set<() => void>();
  contentWindow: unknown;
  addEventListener(_t: "load", l: () => void): void {
    this.listeners.add(l);
  }
  removeEventListener(_t: "load", l: () => void): void {
    this.listeners.delete(l);
  }
  load(): void {
    for (const l of this.listeners) l();
  }
}

export interface Harness {
  router: Router;
  /** Create (and attach) an instance window; open() connects a document in it. */
  instance(appId: string, instanceId: string, opts?: { version?: string; origin?: string; context?: Record<string, unknown>; attach?: boolean }): FakeInstance;
  close(): void;
}

export interface FakeInstance {
  appId: string;
  instanceId: string;
  origin: string;
  frame: FakeFrame;
  attach(): void;
  /** A new document in the instance's window: says hello and connects. */
  open(opts?: { role?: "app" | "loader"; expectedHostOrigins?: string[]; timeoutMs?: number }): Promise<Endpoint>;
  /** Send a raw window message from the instance's window to the host. */
  post(data: unknown, origin?: string): void;
  /** The iframe removed and inserted again: a new window (its document is gone). */
  reinsert(): void;
  aux(endpoint: Endpoint): Promise<Endpoint>;
}

export function harness(options: Partial<RouterOptions> = {}): Harness {
  const hostWindow = new FakeWindow();
  const router = createRouter({ heartbeatMs: 0, ...options, window: hostWindow });
  const endpoints: Endpoint[] = [];
  return {
    router,
    instance(appId, instanceId, opts = {}) {
      const origin = opts.origin ?? `https://${appId.replace(/[^a-z0-9]/g, "")}.run.example`;
      const frame = new FakeFrame();
      let selfWindow = new FakeWindow();
      // The WindowProxy of the iframe as the host sees it: stable across documents, a new one if the iframe is
      // removed and inserted again.
      const windowProxy = () => ({
        postMessage: (m: unknown, targetOrigin: string, transfer?: Transferable[]) => {
          if (targetOrigin !== "*" && targetOrigin !== origin) return;
          selfWindow.dispatch(m, HOST_ORIGIN, parentProxy, transfer);
        },
      });
      let proxy = windowProxy();
      frame.contentWindow = proxy;
      const parentProxy = {
        postMessage: (m: unknown, _targetOrigin: string) => hostWindow.dispatch(m, origin, proxy),
      };
      const inst: FakeInstance = {
        appId,
        instanceId,
        origin,
        frame,
        attach() {
          const a: Parameters<Router["attach"]>[0] = { appId, instanceId, window: proxy, origin, frame };
          if (opts.version !== undefined) a.version = opts.version;
          if (opts.context) a.context = () => opts.context;
          router.attach(a);
        },
        async open(o = {}) {
          selfWindow = new FakeWindow();
          const c: Parameters<typeof connectEndpoint>[0] = { parent: parentProxy, self: selfWindow, expectedHostOrigins: o.expectedHostOrigins ?? [HOST_ORIGIN], timeoutMs: o.timeoutMs ?? 2000 };
          if (o.role) c.role = o.role;
          const endpoint = await connectEndpoint(c);
          endpoints.push(endpoint);
          return endpoint;
        },
        post(data, o = origin) {
          hostWindow.dispatch(data, o, proxy);
        },
        reinsert() {
          selfWindow = new FakeWindow();
          proxy = windowProxy();
          frame.contentWindow = proxy;
        },
        async aux(endpoint) {
          const port = await endpoint.requestPort("worker");
          const e = await connectPort(port, endpoint.identity);
          endpoints.push(e);
          return e;
        },
      };
      if (opts.attach !== false) inst.attach();
      return inst;
    },
    close() {
      for (const e of endpoints) e.close();
      router.close();
    },
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
