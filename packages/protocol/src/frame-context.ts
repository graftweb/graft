/**
 * What an app's document can know of the host's context before it connects (docs/design/04 §SDK.4.1): the theme's
 * mode and the locale, in the frame name the host gives the app's iframe. The runtime origin's /__graft/context.js
 * reads it first in every document, so that the document's color scheme is right from its first paint. With
 * MountOptions.autoHeight the name also asks the script for the document's height (04 §SDK.3.2).
 */
import { FRAME_NAME_PREFIX, HISTORY_LIMITS } from "./history.js";

export interface FrameContext {
  theme?: "light" | "dark";
  /** A BCP 47 language tag, such as "zh-CN". */
  locale?: string;
  /** The host sizes the frame to the document's height (MountOptions.autoHeight): context.js reports it. */
  size?: true;
}

/** The document's height, from context.js to the host: a window-level message, as early.js's diagnostics. */
export interface SizeMessage {
  graft: "size";
  height: number;
}

export function isSizeMessage(data: unknown): data is SizeMessage {
  const d = data as SizeMessage | null;
  return typeof d === "object" && d !== null && d.graft === "size" && typeof d.height === "number" && Number.isFinite(d.height);
}

/** BCP 47 asks implementations to support tags of at least 35 characters; longer ones are left out. */
const LOCALE_MAX = 35;
const LOCALE = /^[A-Za-z0-9]{1,8}(-[A-Za-z0-9]{1,8}){0,7}$/;

/** The parts of a context a frame name may carry; null when none is valid. */
export function frameContextOf(ctx: { theme?: { mode?: unknown } | null; locale?: unknown } | null | undefined): FrameContext | null {
  const out: FrameContext = {};
  const mode = ctx?.theme?.mode;
  if (mode === "light" || mode === "dark") out.theme = mode;
  if (typeof ctx?.locale === "string" && ctx.locale.length <= LOCALE_MAX && LOCALE.test(ctx.locale)) out.locale = ctx.locale;
  return out.theme || out.locale ? out : null;
}

/**
 * A frame name ("graft:<appId>", with or without a history seed) that also carries ctx, as the seed JSON's ctx
 * field. The name as it was when there is no context, it is not a Graft frame name, or it would be too long.
 */
export function withFrameContext(name: string, ctx: FrameContext | null): string {
  if (!ctx || !name.startsWith(FRAME_NAME_PREFIX)) return name;
  const nl = name.indexOf("\n");
  let json: Record<string, unknown> = {};
  if (nl >= 0) {
    try {
      const parsed: unknown = JSON.parse(name.slice(nl + 1));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return name;
      json = parsed as Record<string, unknown>;
    } catch {
      return name;
    }
  }
  const out = (nl < 0 ? name : name.slice(0, nl)) + "\n" + JSON.stringify({ ...json, ctx });
  return new TextEncoder().encode(out).length <= HISTORY_LIMITS.frameNameBytes ? out : name;
}

/** The context a frame name carries, or null. */
export function readFrameContext(name: string): FrameContext | null {
  if (!name.startsWith(FRAME_NAME_PREFIX)) return null;
  const nl = name.indexOf("\n");
  if (nl < 0) return null;
  try {
    const ctx = (JSON.parse(name.slice(nl + 1)) as { ctx?: unknown } | null)?.ctx as { theme?: unknown; locale?: unknown; size?: unknown } | undefined;
    if (!ctx || typeof ctx !== "object") return null;
    const out = frameContextOf({ theme: { mode: ctx.theme }, locale: ctx.locale });
    return ctx.size === true ? { ...out, size: true } : out;
  } catch {
    return null;
  }
}
