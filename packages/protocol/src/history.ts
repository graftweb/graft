/**
 * Route binding (docs/design/07): the window-level history messages between an app document's history shim and
 * the host, and the seed the host writes into the app's frame name before the document loads.
 * The host owns the history of a bound app; the shim turns the app's pushState into requests to the host.
 */

/** Version of the history messages and of the seed. */
export const HISTORY_VERSION = 1;

/** Limits of route binding (docs/design/07 §3.4, §6.1). Sizes are UTF-8 bytes. */
export const HISTORY_LIMITS = {
  /** An app route (path, search and hash) after normalization. */
  routeBytes: 2 * 1024,
  /** A host URL (path, search and hash) a binding writes. */
  hostUrlBytes: 8 * 1024,
  /** The app state carried in a seed; a larger one is left out (seed.ref) and sent in a sync after ready. */
  seedStateBytes: 32 * 1024,
  /** The whole frame name with its seed. */
  frameNameBytes: 40 * 1024,
} as const;

/** Prefix of the frame name of an app's iframe: "graft:<appId>", then optionally a newline and the seed JSON. */
export const FRAME_NAME_PREFIX = "graft:";

/** "host": the host owns the app's history; "isolated": the app's navigations make no history entries at all. */
export type HistoryMode = "host" | "isolated";

export interface HistoryScroll {
  x: number;
  y: number;
}

/** What the host writes into the frame name, for the shim to read synchronously before the app's router starts. */
export interface HistorySeed {
  v: typeof HISTORY_VERSION;
  /** The app route of the host's current entry. */
  route: string;
  /** The app state of that entry; absent when ref is set. */
  state?: unknown;
  /** The state was too large or not JSON: it follows in a sync after the shim's ready. */
  ref?: true;
  /** Index of the host's current entry and the length of the joint session history (the app's virtual history.length). */
  i: number;
  length: number;
  /** Origin of the host page: the only target of the shim's messages. */
  host: string;
  mode: HistoryMode;
  /** seq of the last pop the host sent: a new document starts acknowledging from it (a document that never got that pop). */
  seq?: number;
  /** The host follows the documents' titles: the shim reports document.title in title messages. */
  titles?: true;
}

interface HistoryBase {
  graft: "history";
}

// ---- App → host ----

/** The document started and the shim is active. Answered with sync. */
export interface HistoryReadyMessage extends HistoryBase {
  t: "ready";
  route: string;
  state?: unknown;
  mode: HistoryMode;
  v: number;
  /** seq of the last pop this document applied. */
  ack?: number;
}

/** The app made a new entry (its router called pushState). */
export interface HistoryPushMessage extends HistoryBase {
  t: "push";
  route: string;
  state?: unknown;
  /** Scroll position to store in the entry being left. */
  scroll?: HistoryScroll;
  /** Trusted user input in the app's document since the last push or pop. */
  user: boolean;
  /** Reported by a new document after a full-page navigation of the app (MPA). */
  arrived?: boolean;
  ack: number;
}

/** The app rewrote its current entry. */
export interface HistoryReplaceMessage extends HistoryBase {
  t: "replace";
  route: string;
  state?: unknown;
  /** The browser traversed a real entry of the iframe that slipped past the shim; the host URL follows. */
  real?: boolean;
  ack: number;
}

/** The document's title (document.title) changed, or a document started with one; only when the seed says titles. */
export interface HistoryTitleMessage extends HistoryBase {
  t: "title";
  title: string;
}

/** The app asked to traverse (back, forward, go); calls in one task are merged. */
export interface HistoryGoMessage extends HistoryBase {
  t: "go";
  delta: number;
  ack: number;
}

// ---- Host → app ----

/** The host's current entry changed: a traversal, or a navigation of the host itself that already made the entry. */
export interface HistoryPopMessage extends HistoryBase {
  t: "pop";
  route: string;
  state?: unknown;
  scroll?: HistoryScroll;
  i: number;
  length: number;
  seq: number;
  cause: "traverse" | "host";
}

/** Index and length of the host's history; the state when the seed left it out. */
export interface HistorySyncMessage extends HistoryBase {
  t: "sync";
  i: number;
  length: number;
  /** Present (possibly null) when the seed had ref. */
  state?: unknown;
  seq?: number;
  /** The whole seed, for a shim that found none in its frame name (the app overwrote it); the shim activates on it. */
  seed?: HistorySeed;
}

export type HistoryAppMessage = HistoryReadyMessage | HistoryPushMessage | HistoryReplaceMessage | HistoryGoMessage | HistoryTitleMessage;
export type HistoryHostMessage = HistoryPopMessage | HistorySyncMessage;
export type HistoryMessage = HistoryAppMessage | HistoryHostMessage;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isRoute = (v: unknown): v is string => typeof v === "string" && v.startsWith("/");
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isOptBool = (v: unknown) => v === undefined || typeof v === "boolean";
const isScroll = (v: unknown): v is HistoryScroll => isObj(v) && Number.isFinite(v.x) && Number.isFinite(v.y);
const isMode = (v: unknown): v is HistoryMode => v === "host" || v === "isolated";
const isSeed = (s: unknown): s is HistorySeed => isObj(s) && s.v === HISTORY_VERSION && isRoute(s.route) && isCount(s.i) &&
  isCount(s.length) && typeof s.host === "string" && isMode(s.mode) && (s.ref === undefined || s.ref === true) && (s.seq === undefined || isCount(s.seq)) &&
  (s.titles === undefined || s.titles === true);

/**
 * A history message from an app document, by its shape only. The host still checks the sender (e.source, e.origin),
 * the size limits and the route itself.
 */
export function isHistoryAppMessage(data: unknown): data is HistoryAppMessage {
  if (!isObj(data) || data.graft !== "history") return false;
  switch (data.t) {
    case "ready":
      return isRoute(data.route) && isMode(data.mode) && Number.isSafeInteger(data.v) && (data.ack === undefined || isCount(data.ack));
    case "push":
      return isRoute(data.route) && typeof data.user === "boolean" && isOptBool(data.arrived) &&
        (data.scroll === undefined || isScroll(data.scroll)) && isCount(data.ack);
    case "replace":
      return isRoute(data.route) && isOptBool(data.real) && isCount(data.ack);
    case "go":
      return Number.isSafeInteger(data.delta) && data.delta !== 0 && isCount(data.ack);
    case "title":
      return typeof data.title === "string";
    default:
      return false;
  }
}

/** A history message from the host, by its shape only (the shim checks e.source and e.origin). */
export function isHistoryHostMessage(data: unknown): data is HistoryHostMessage {
  if (!isObj(data) || data.graft !== "history") return false;
  switch (data.t) {
    case "pop":
      return isRoute(data.route) && isCount(data.i) && isCount(data.length) && isCount(data.seq) &&
        (data.cause === "traverse" || data.cause === "host") && (data.scroll === undefined || isScroll(data.scroll));
    case "sync":
      return isCount(data.i) && isCount(data.length) && (data.seq === undefined || isCount(data.seq)) &&
        (data.seed === undefined || isSeed(data.seed));
    default:
      return false;
  }
}

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/** Values JSON keeps as they are: what a seed can carry without changing the state the app reads. */
function jsonSafe(v: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (v === null || typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) if (!(i in v) || !jsonSafe(v[i], depth + 1)) return false;
    return true;
  }
  if (typeof v === "object") {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return false;
    for (const k of Object.keys(v)) if (!jsonSafe((v as Record<string, unknown>)[k], depth + 1)) return false;
    return true;
  }
  return false;
}

/**
 * The frame name of an app's iframe: "graft:<appId>", and with a seed a newline and its JSON. A state that is
 * not plain JSON or over HISTORY_LIMITS.seedStateBytes is left out (ref: true). Returns null when the name would
 * still be over HISTORY_LIMITS.frameNameBytes (a route over its own limit).
 */
export function encodeFrameName(appId: string, seed?: HistorySeed | null): string | null {
  const base = FRAME_NAME_PREFIX + appId;
  if (!seed) return base;
  const { state, ref: _ref, ...rest } = seed;
  let withState: string | null = null;
  if (!seed.ref && state !== undefined && jsonSafe(state)) {
    const s = JSON.stringify(state);
    if (utf8Bytes(s) <= HISTORY_LIMITS.seedStateBytes) withState = JSON.stringify({ ...rest, state });
  }
  const json = withState ?? JSON.stringify(state === undefined && !seed.ref ? rest : { ...rest, ref: true });
  const name = base + "\n" + json;
  return utf8Bytes(name) <= HISTORY_LIMITS.frameNameBytes ? name : null;
}

/**
 * Reads a frame name: the appId and the seed, or null when it is not a Graft frame name. A seed that is not
 * well-formed reads as null (the shim stays inactive and waits for a sync).
 */
export function decodeFrameName(name: string): { appId: string; seed: HistorySeed | null } | null {
  if (!name.startsWith(FRAME_NAME_PREFIX)) return null;
  const nl = name.indexOf("\n");
  const appId = name.slice(FRAME_NAME_PREFIX.length, nl < 0 ? undefined : nl);
  if (!appId) return null;
  if (nl < 0) return { appId, seed: null };
  let s: unknown;
  try {
    s = JSON.parse(name.slice(nl + 1));
  } catch {
    return { appId, seed: null };
  }
  if (!isSeed(s)) return { appId, seed: null };
  const seed: HistorySeed = { v: HISTORY_VERSION, route: s.route, i: s.i, length: s.length, host: s.host, mode: s.mode };
  if (s.seq !== undefined) seed.seq = s.seq;
  if (s.titles) seed.titles = true;
  if (s.ref) seed.ref = true;
  else if ("state" in s) seed.state = s.state;
  return { appId, seed };
}
