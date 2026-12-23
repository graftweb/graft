// A minimal host end of the channel handshake (docs/design/02 §3.1) for the loader tests: hello → welcome with a
// port, sync → ready, calls to a table of host methods. The SDK's router replaces it in the full-stack tests.
import { PROTOCOL_VERSION, isHelloMessage, toWireError } from "@graft/protocol";
import type { PortMessage, Source, WelcomeMessage } from "@graft/protocol";

export interface ShimInstance {
  instanceId: string;
  appId: string;
  frame: HTMLIFrameElement;
  origin: string;
}

export type ShimMethod = (arg: unknown, ctx: { caller: Source }) => unknown;

export function startShim(methods: Record<string, ShimMethod>) {
  const instances = new Set<ShimInstance>();
  const hellos: { instanceId: string; role: string }[] = [];
  let docSeq = 0;
  addEventListener("message", (e) => {
    if (!isHelloMessage(e.data)) return;
    const inst = [...instances].find((i) => i.frame.contentWindow === e.source && i.origin === e.origin);
    if (!inst) return;
    hellos.push({ instanceId: inst.instanceId, role: e.data.role });
    const ch = new MessageChannel();
    const welcome: WelcomeMessage = { graft: "welcome", v: PROTOCOL_VERSION, instanceId: inst.instanceId, appId: inst.appId, host: { origin: location.origin, caps: [] }, docSeq: ++docSeq };
    (e.source as Window).postMessage(welcome, { targetOrigin: e.origin, transfer: [ch.port2] });
    const port = ch.port1;
    const caller: Source = { kind: "app", appId: inst.appId, instanceId: inst.instanceId };
    port.onmessage = async (m) => {
      const msg = m.data as PortMessage;
      if (msg.t === "sync") port.postMessage({ t: "ready", interest: [] });
      else if (msg.t === "call") {
        const fn = methods[msg.m];
        try {
          if (!fn) throw Object.assign(new Error("no method " + msg.m), { code: "E_NOT_FOUND_METHOD" });
          const v = await fn(msg.a[0], { caller });
          port.postMessage({ t: "ret", id: msg.id, v });
        } catch (err) {
          port.postMessage({ t: "err", id: msg.id, e: toWireError(err) });
        }
      }
    };
  });
  return { instances, hellos };
}
