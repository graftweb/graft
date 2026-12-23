import { BOOT_METHODS, PROTOCOL_RANGE, fromWireError, isWelcomeMessage } from "@graftweb/protocol";
import type { HelloMessage, PortMessage, WelcomeMessage } from "@graftweb/protocol";

/**
 * The loader's end of a channel (docs/design/02 §3.1): it says hello to the window that embeds it, takes the port
 * the host answers with, declares nothing, and calls the host's graft.boot.* methods.
 */
export interface BootClient {
  readonly welcome: WelcomeMessage;
  call<T>(method: string, arg?: unknown): Promise<T>;
  close(): void;
}

export function connectLoader(opts: {
  parent: Window;
  sdk: string;
  /** Whether a host origin may answer; checked when the welcome arrives. */
  accept(origin: string): Promise<boolean>;
  timeoutMs: number;
}): Promise<BootClient> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { removeEventListener("message", onMessage); reject(new Error("no host answered")); }, opts.timeoutMs);
    const onMessage = async (e: MessageEvent) => {
      if (e.source !== opts.parent || !isWelcomeMessage(e.data)) return;
      const port = e.ports[0];
      if (!(await opts.accept(e.origin))) return;
      clearTimeout(timer);
      removeEventListener("message", onMessage);
      const w = e.data as WelcomeMessage;
      if (w.error || !port) { reject(w.error ? fromWireError(w.error) : new Error("welcome without a port")); return; }
      resolve(open(port, w));
    };
    addEventListener("message", onMessage);
    const hello: HelloMessage = { graft: "hello", v: [PROTOCOL_RANGE[0], PROTOCOL_RANGE[1]], role: "loader", sdk: opts.sdk, caps: [] };
    opts.parent.postMessage(hello, "*");
  });
}

function open(port: MessagePort, welcome: WelcomeMessage): BootClient {
  let next = 1;
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>();
  const handle = (m: PortMessage) => {
    if (m.t === "batch") { for (const x of m.ms) handle(x); return; }
    if (m.t === "ping") { port.postMessage({ t: "pong" }); return; }
    if (m.t === "ret" || m.t === "err") {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.t === "ret") p.resolve(m.v);
      else p.reject(fromWireError(m.e));
    }
  };
  port.onmessage = (e) => handle(e.data as PortMessage);
  port.postMessage({ t: "sync", methods: [], events: [], subs: [] });
  return {
    welcome,
    call<T>(method: string, arg?: unknown) {
      return new Promise<T>((resolve, reject) => {
        const id = next++;
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        port.postMessage({ t: "call", id, to: { kind: "host" }, m: method, a: arg === undefined ? [] : [arg] });
      });
    },
    close() {
      try { port.postMessage({ t: "bye" }); } catch { /* closed */ }
      port.close();
      for (const p of pending.values()) p.reject(new Error("closed"));
      pending.clear();
    },
  };
}

export { BOOT_METHODS };
