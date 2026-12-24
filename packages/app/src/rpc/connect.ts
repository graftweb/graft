/**
 * The document side of the handshake (docs/design/02 §3.1): say hello to the window
 * that embeds us, accept a welcome only from that window and an allowed host origin,
 * and build the endpoint on the port it carries.
 */
import {
  CAPS,
  GraftError,
  PROTOCOL_RANGE,
  fromWireError,
  isWelcomeMessage,
  type HelloMessage,
  type Role,
  type WelcomeMessage,
} from "@graftweb/protocol";
import { Endpoint } from "./endpoint.js";

export const SDK_VERSION = "0.0.0";

/** What the handshake needs from the document's window (injectable for tests). */
export interface WindowLike {
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
}

export interface TargetWindow {
  postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void;
}

export interface ConnectOptions {
  /** Default 10 000. */
  timeoutMs?: number;
  /** The embedding window: window.parent, or window.opener in a tab of its own. */
  parent?: TargetWindow;
  /** This document's window (where the welcome arrives). */
  self?: WindowLike;
  /**
   * Host origins a welcome may come from. Default: from the runtime's /__graft/env.json
   * (hostOrigins), and location.ancestorOrigins[0] where the browser has it.
   */
  expectedHostOrigins?: readonly string[];
  role?: Role;
  contentHash?: string;
}

interface Env {
  hostOrigins?: string[];
  contentHash?: string;
}

async function readEnv(): Promise<Env | undefined> {
  if (typeof fetch !== "function" || typeof location === "undefined") return undefined;
  try {
    const res = await fetch("/__graft/env.json", { cache: "no-store" });
    if (!res.ok) return undefined;
    return (await res.json()) as Env;
  } catch {
    return undefined;
  }
}

function defaultParent(): TargetWindow | undefined {
  if (typeof window === "undefined") return undefined;
  if (window.parent && window.parent !== window) return window.parent;
  return (window.opener as Window | null) ?? undefined;
}

/** The origin checks: in env.hostOrigins, and equal to ancestorOrigins[0] where available. */
async function originCheck(options: ConnectOptions): Promise<{ check: (origin: string) => boolean; contentHash?: string }> {
  if (options.expectedHostOrigins) {
    const allowed = new Set(options.expectedHostOrigins);
    return { check: (o) => allowed.has(o) || allowed.has("*") };
  }
  const env = await readEnv();
  // "null" is a masked origin, not the host's: Firefox masks ancestorOrigins under the referrerpolicy="no-referrer"
  // the host puts on its iframes. Nothing to compare then; env.json's hostOrigins still decide.
  const listed = typeof location !== "undefined" ? (location as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins?.[0] : undefined;
  const ancestor = listed === "null" ? undefined : listed;
  const hosts = env?.hostOrigins;
  const out: { check: (origin: string) => boolean; contentHash?: string } = {
    check: (o) => {
      if (ancestor !== undefined && o !== ancestor) return false;
      if (hosts) return hosts.includes(o) || hosts.includes("*");
      return ancestor !== undefined;
    },
  };
  if (env?.contentHash !== undefined) out.contentHash = env.contentHash;
  return out;
}

/** Handshake with the embedding host and return the document's endpoint (docs/design/02 §3.1). */
export async function connectEndpoint(options: ConnectOptions = {}): Promise<Endpoint> {
  const parent = options.parent ?? defaultParent();
  const self = options.self ?? (typeof window !== "undefined" ? (window as unknown as WindowLike) : undefined);
  if (!parent || !self) throw new GraftError("E_TARGET_UNAVAILABLE", "not embedded by a Graft host");
  const timeoutMs = options.timeoutMs ?? 10_000;
  const { check, contentHash: envHash } = await originCheck(options);

  const welcome = await new Promise<{ msg: WelcomeMessage; port: MessagePort }>((resolve, reject) => {
    const timer = setTimeout(() => {
      self.removeEventListener("message", onMessage);
      reject(new GraftError("E_TARGET_UNAVAILABLE", `no Graft host answered within ${timeoutMs} ms`, { hint: "Open the app from its host, or connect with a standalone fallback." }));
    }, timeoutMs);
    function onMessage(event: MessageEvent) {
      if (event.source !== (parent as unknown) || !isWelcomeMessage(event.data) || !check(event.origin)) return;
      clearTimeout(timer);
      self!.removeEventListener("message", onMessage);
      const msg = event.data;
      if (msg.error) return reject(fromWireError(msg.error));
      const port = event.ports[0];
      if (!port) return reject(new GraftError("E_PROTOCOL", "welcome without a port"));
      resolve({ msg, port });
    }
    self.addEventListener("message", onMessage);
    const hello: HelloMessage = { graft: "hello", v: [PROTOCOL_RANGE[0], PROTOCOL_RANGE[1]], role: options.role ?? "app", sdk: SDK_VERSION, caps: [CAPS.batch] };
    const hash = options.contentHash ?? envHash;
    if (hash !== undefined) hello.contentHash = hash;
    parent.postMessage(hello, "*");
  });

  const w = welcome.msg;
  const endpoint = new Endpoint(welcome.port, { appId: w.appId, instanceId: w.instanceId }, {
    batching: w.host.caps.includes(CAPS.batch),
    info: { docSeq: w.docSeq, host: w.host, context: w.context ?? {} },
  });
  if (typeof addEventListener === "function" && self === (globalThis as unknown)) {
    addEventListener("pagehide", () => endpoint.close(), { once: true });
  }
  await endpoint.connected;
  return endpoint;
}

/**
 * Build an endpoint on an additional port the host issued (app.requestPort), for
 * example inside a worker. The identity is the one of the document that asked for it.
 */
export async function connectPort(port: MessagePort, identity: { appId: string; instanceId: string }): Promise<Endpoint> {
  const endpoint = new Endpoint(port, identity);
  await endpoint.connected;
  return endpoint;
}
