/**
 * The wire protocol between a host and the documents of its app instances
 * (docs/design/02 §3–§4). Window-level messages (hello, welcome, diag) go through
 * window.postMessage; everything else goes through the channel's MessagePort.
 * Every message is a plain structured-clone-safe object; xs lists the objects in the
 * message that are transferred rather than cloned.
 */
import type { AccessList } from "./access.js";
import type { WireError } from "./errors.js";
import type { Source } from "./source.js";

export const PROTOCOL_VERSION = 1;
/** Protocol major versions this build speaks. */
export const PROTOCOL_RANGE: readonly [number, number] = [1, 1];

/** Optional capabilities negotiated in hello/welcome. */
export const CAPS = {
  batch: "batch",
  nativeStreams: "native-streams",
  /** The host navigates its page when an app asks (app.navigateHost, policy.onNavigateRequest). */
  navigateHost: "navigate-host",
} as const;

export type Role = "loader" | "app";

// ---- Window-level messages ----

export interface HelloMessage {
  graft: "hello";
  /** Supported protocol versions, [min, max]. */
  v: [number, number];
  role: Role;
  /** Version of the SDK that sent it. */
  sdk: string;
  caps: string[];
  /** contentHash of the package the document was served from (docs/design/01 §5.5). */
  contentHash?: string;
}

export interface WelcomeMessage {
  graft: "welcome";
  /** The protocol version chosen by the host. */
  v: number;
  instanceId: string;
  appId: string;
  host: { origin: string; caps: string[] };
  /** Increments with every document of the instance. */
  docSeq: number;
  /** Launch context the host hands to the app (params, route, version, ...). */
  context?: Record<string, unknown>;
  /** Set when the host refuses the connection (E_PROTOCOL_VERSION ...); no port then. */
  error?: WireError;
}

export interface DiagMessage {
  graft: "diag";
  items: unknown[];
}

export type WindowMessage = HelloMessage | WelcomeMessage | DiagMessage;

export function isHelloMessage(data: unknown): data is HelloMessage {
  const d = data as Partial<HelloMessage> | null;
  return (
    !!d &&
    typeof d === "object" &&
    d.graft === "hello" &&
    Array.isArray(d.v) &&
    d.v.length === 2 &&
    d.v.every((n) => Number.isInteger(n)) &&
    (d.role === "loader" || d.role === "app") &&
    typeof d.sdk === "string" &&
    Array.isArray(d.caps) &&
    d.caps.every((c) => typeof c === "string") &&
    (d.contentHash === undefined || typeof d.contentHash === "string")
  );
}

export function isWelcomeMessage(data: unknown): data is WelcomeMessage {
  const d = data as Partial<WelcomeMessage> | null;
  return (
    !!d &&
    typeof d === "object" &&
    d.graft === "welcome" &&
    typeof d.v === "number" &&
    typeof d.instanceId === "string" &&
    typeof d.appId === "string" &&
    typeof d.docSeq === "number" &&
    !!d.host &&
    typeof d.host.origin === "string"
  );
}

export function isDiagMessage(data: unknown): data is DiagMessage {
  const d = data as Partial<DiagMessage> | null;
  return !!d && typeof d === "object" && d.graft === "diag" && Array.isArray(d.items);
}

/** Pick the highest version both sides speak, or null. */
export function negotiateVersion(theirs: readonly [number, number], ours: readonly [number, number] = PROTOCOL_RANGE): number | null {
  const lo = Math.max(theirs[0], ours[0]);
  const hi = Math.min(theirs[1], ours[1]);
  return lo <= hi ? hi : null;
}

// ---- Port messages ----

export type WireTarget = { kind: "host" } | { kind: "app"; appId: string; instanceId?: string };

/** Which sources a subscription listens to. */
export type SubFrom = "host" | "*" | string | string[];

/** JSON Schemas of a method's parameters and result, for capability descriptions. */
export interface MethodSchema {
  params?: unknown[];
  returns?: unknown;
}

/** JSON Schema of an event's payload, for capability descriptions. */
export interface EventSchema {
  payload?: unknown;
}

export interface MethodMeta {
  allow?: AccessList;
  instances?: "primary" | "any";
  /** For graft.describe and describeForAI. */
  description?: string;
  schema?: MethodSchema;
}

export interface EventMeta {
  allow?: AccessList;
  await?: boolean;
  cancelable?: boolean;
  description?: string;
  schema?: EventSchema;
}

export interface MethodDecl {
  m: string;
  opts: MethodMeta;
}

export interface EventDecl {
  ev: string;
  opts: EventMeta;
}

export interface SubDecl {
  sid: number;
  ev: string;
  from: SubFrom;
  prio: number;
  filter?: unknown;
}

interface WithXs {
  xs?: Transferable[];
}

/** Full snapshot of a document's registrations, sent once after welcome. */
export interface SyncMsg {
  t: "sync";
  methods: MethodDecl[];
  events: EventDecl[];
  subs: SubDecl[];
}
/** Handshake complete; the event patterns this document's emits currently have subscribers for. */
export interface ReadyMsg {
  t: "ready";
  interest: string[];
}
export interface RegMsg {
  t: "reg";
  m: string;
  opts: MethodMeta;
}
export interface UnregMsg {
  t: "unreg";
  m: string;
}
export interface CallMsg extends WithXs {
  t: "call";
  id: number;
  to: WireTarget;
  m: string;
  a: unknown[];
  /** Remaining time in ms (0 = none). */
  dl?: number;
  /** How long to wait for the target to register the method, ms. */
  wp?: number;
  /** Written by the host when it delivers the call. */
  from?: Source;
  /** Caller's app version, written by the host. */
  fv?: string;
}
export interface RetMsg extends WithXs {
  t: "ret";
  id: number;
  v?: unknown;
}
export interface ErrMsg {
  t: "err";
  id: number;
  e: WireError;
}
export interface CancelMsg {
  t: "cancel";
  id: number;
  reason?: string;
}
/**
 * Host to app: the call id went to an interactive host method, which waits for the user. The caller stops its
 * timer; only cancelling the call ends it. SDKs that do not know it drop it, as any unknown t.
 */
export interface WaitMsg {
  t: "wait";
  id: number;
}
export interface DeclMsg {
  t: "decl";
  ev: string;
  opts: EventMeta;
}
/** Subscribe. Answered with ret (subscribed) or err (E_ACCESS_DENIED ...). */
export interface SubMsg extends SubDecl {
  t: "sub";
  id: number;
}
export interface UnsubMsg {
  t: "unsub";
  sid: number;
}
/** A subscription the host accepted earlier is withdrawn (late declaration, policy change). */
export interface RevokeMsg {
  t: "revoke";
  sid: number;
  e: WireError;
}
/** Changes to the patterns this document's events have subscribers for. With id, answer with ret. */
export interface InterestMsg {
  t: "interest";
  id?: number;
  add: string[];
  del: string[];
}
export interface EmitMsg extends WithXs {
  t: "emit";
  /** Present when the emitter awaits the result. */
  id?: number;
  ev: string;
  p: unknown;
  wait: boolean;
  cancelable: boolean;
  dl?: number;
  /** Per-segment subscriber timeout, ms. */
  st?: number;
  onError?: "continue" | "abort";
}
/** Delivery to a subscriber document; sids run in order. */
export interface EvMsg extends WithXs {
  t: "ev";
  id?: number;
  ev: string;
  p: unknown;
  from: Source;
  sids: number[];
  wait: boolean;
  cancelable: boolean;
  dl?: number;
}
export interface EvAckMsg extends WithXs {
  t: "evack";
  id: number;
  p?: unknown;
  cancelled?: boolean;
  reason?: string;
  /** Errors of subscriptions in the segment (the payload continues from the last good one). */
  errs?: { sid: number; e: WireError }[];
}
export interface EvRetMsg extends WithXs {
  t: "evret";
  id: number;
  p: unknown;
  cancelled: boolean;
  by?: Source;
  reason?: string;
  errs: { by: Source; e: WireError }[];
}
/** Ask the host for an additional port (answered with ret, xs: [port]). */
export interface PortMsg {
  t: "port";
  id: number;
  purpose: string;
}
export interface PingMsg {
  t: "ping";
}
export interface PongMsg {
  t: "pong";
}
export interface ByeMsg {
  t: "bye";
}
/** The app finished registering (app.ready()); the host may treat it as ready. */
export interface AppReadyMsg {
  t: "appready";
}
/** Reserved: a direct channel to another app (not used in protocol version 1). */
export interface LinkMsg extends WithXs {
  t: "link";
  peer: Source;
}
export interface BatchMsg {
  t: "batch";
  ms: PortMessage[];
}

export type PortMessage =
  | SyncMsg
  | ReadyMsg
  | RegMsg
  | UnregMsg
  | CallMsg
  | RetMsg
  | ErrMsg
  | CancelMsg
  | WaitMsg
  | DeclMsg
  | SubMsg
  | UnsubMsg
  | RevokeMsg
  | InterestMsg
  | EmitMsg
  | EvMsg
  | EvAckMsg
  | EvRetMsg
  | PortMsg
  | PingMsg
  | PongMsg
  | ByeMsg
  | AppReadyMsg
  | LinkMsg
  | BatchMsg;

export type PortMessageType = PortMessage["t"];

// ---- Validation of untrusted input ----

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
const isStr = (v: unknown, max = 256): v is string => typeof v === "string" && v.length <= max;
const isOptStr = (v: unknown, max = 4096) => v === undefined || isStr(v, max);
const isOptNum = (v: unknown) => v === undefined || (typeof v === "number" && Number.isFinite(v) && v >= 0);
const isOptBool = (v: unknown) => v === undefined || typeof v === "boolean";
const isStrArr = (v: unknown, max = 256) => Array.isArray(v) && v.every((x) => isStr(x, max));
const isOptXs = (v: unknown) => v === undefined || Array.isArray(v);
const isWireErr = (v: unknown) => isObj(v) && isStr(v.code, 64) && typeof v.message === "string";

function isAccess(v: unknown): boolean {
  return v === undefined || v === "*" || v === "host" || isStrArr(v, 160);
}
const isDoc = (v: Record<string, unknown>) => isOptStr(v.description, 2000) && (v.schema === undefined || isObj(v.schema));
function isMethodMeta(v: unknown): boolean {
  return isObj(v) && isAccess(v.allow) && (v.instances === undefined || v.instances === "primary" || v.instances === "any") && isDoc(v);
}
function isEventMeta(v: unknown): boolean {
  return isObj(v) && isAccess(v.allow) && isOptBool(v.await) && isOptBool(v.cancelable) && isDoc(v);
}
function isTarget(v: unknown): boolean {
  if (!isObj(v)) return false;
  if (v.kind === "host") return true;
  return v.kind === "app" && isStr(v.appId, 160) && isOptStr(v.instanceId, 128);
}
function isSubFrom(v: unknown): boolean {
  return isStr(v, 160) || isStrArr(v, 160);
}
function isSubDecl(v: unknown): boolean {
  return isObj(v) && isId(v.sid) && isStr(v.ev) && isSubFrom(v.from) && typeof v.prio === "number" && Number.isFinite(v.prio);
}

/**
 * Structural check of a message received from an untrusted document. It validates
 * shapes only; names, access and limits are checked by the router. Returns false for
 * anything malformed, including messages only the host may send.
 */
export function isAppToHostMessage(data: unknown, depth = 0): data is PortMessage {
  if (!isObj(data)) return false;
  switch (data.t) {
    case "sync":
      return (
        Array.isArray(data.methods) &&
        data.methods.every((d) => isObj(d) && isStr(d.m) && isMethodMeta(d.opts)) &&
        Array.isArray(data.events) &&
        data.events.every((d) => isObj(d) && isStr(d.ev) && isEventMeta(d.opts)) &&
        Array.isArray(data.subs) &&
        data.subs.every(isSubDecl)
      );
    case "reg":
      return isStr(data.m) && isMethodMeta(data.opts);
    case "unreg":
      return isStr(data.m);
    case "call":
      return isId(data.id) && isTarget(data.to) && isStr(data.m) && Array.isArray(data.a) && isOptNum(data.dl) && isOptNum(data.wp) && isOptXs(data.xs);
    case "ret":
      return isId(data.id) && isOptXs(data.xs);
    case "err":
      return isId(data.id) && isWireErr(data.e);
    case "cancel":
      return isId(data.id) && isOptStr(data.reason);
    case "decl":
      return isStr(data.ev) && isEventMeta(data.opts);
    case "sub":
      return isId(data.id) && isSubDecl(data);
    case "unsub":
      return isId(data.sid);
    case "emit":
      return (
        (data.id === undefined || isId(data.id)) &&
        isStr(data.ev) &&
        typeof data.wait === "boolean" &&
        typeof data.cancelable === "boolean" &&
        isOptNum(data.dl) &&
        isOptNum(data.st) &&
        (data.onError === undefined || data.onError === "continue" || data.onError === "abort") &&
        isOptXs(data.xs)
      );
    case "evack":
      return (
        isId(data.id) &&
        isOptBool(data.cancelled) &&
        isOptStr(data.reason) &&
        (data.errs === undefined || (Array.isArray(data.errs) && data.errs.every((x) => isObj(x) && isId(x.sid) && isWireErr(x.e)))) &&
        isOptXs(data.xs)
      );
    case "port":
      return isId(data.id) && isStr(data.purpose, 64);
    case "ping":
    case "pong":
    case "bye":
    case "appready":
      return true;
    case "batch":
      return depth === 0 && Array.isArray(data.ms) && data.ms.length <= 4096 && data.ms.every((m) => isAppToHostMessage(m, 1));
    default:
      return false;
  }
}
