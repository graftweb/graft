import type { JsonValue } from "./deps.js";

/** docs/design/04 §SDK.4.1 */
export interface AppContext {
  appId: string;
  instanceId: string;
  version: string;
  params: Record<string, JsonValue>;
  route: string;
  host: { name: string; sdkVersion: string; origin: string; capabilities: string[] };
  locale?: string;
  theme?: { mode: "light" | "dark"; tokens?: Record<string, string> };
  /** Who is signed in to the host, for display only (the host decides whether to give it). */
  user?: { id: string; displayName: string; avatar?: string };
  /** The host's IANA time zone name, such as "Asia/Shanghai". */
  timeZone?: string;
  /** Diagnostics the manifest asked for (docs/design/04 §SDK.7.5). */
  diagnostics: { errors: boolean; console: boolean };
  /** How the host binds the app's history (docs/design/07 §10.2); null when it does not. */
  binding: { mode: "path" | "param" | "isolated" } | null;
}

/**
 * Keep <html> as the runtime origin's context.js set it before the app connected (data-graft-theme, the color scheme):
 * a frame's later documents read the name the frame was created with, and the host's context changes.
 */
export function syncDocument(ctx: AppContext): void {
  try {
    (globalThis as { __graftContext?: { apply(c: unknown): void } }).__graftContext?.apply(ctx);
  } catch {
    // Not the runtime's script: nothing to keep in step.
  }
}

function str(v: unknown, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}

/** Read the context the host sent, tolerating missing fields. */
export function readContext(
  raw: Record<string, unknown>,
  ids: { appId: string; instanceId: string },
  host: { origin: string; caps: string[] },
): AppContext {
  const h = (raw.host ?? {}) as Record<string, unknown>;
  const d = raw.diagnostics;
  const diag =
    d === false
      ? { errors: false, console: false }
      : d && typeof d === "object"
        ? { errors: (d as { errors?: boolean }).errors !== false, console: (d as { console?: boolean }).console === true }
        : { errors: true, console: false };
  const ctx: AppContext = {
    appId: str(raw.appId, ids.appId),
    instanceId: str(raw.instanceId, ids.instanceId),
    version: str(raw.version, ""),
    params: (raw.params && typeof raw.params === "object" ? raw.params : {}) as Record<string, JsonValue>,
    route: str(raw.route, "/"),
    host: { name: str(h.name, ""), sdkVersion: str(h.sdkVersion, ""), origin: host.origin, capabilities: host.caps },
    diagnostics: diag,
    binding: null,
  };
  const mode = (raw.binding as { mode?: unknown } | null | undefined)?.mode;
  if (mode === "path" || mode === "param" || mode === "isolated") ctx.binding = { mode };
  if (typeof raw.locale === "string") ctx.locale = raw.locale;
  if (raw.theme && typeof raw.theme === "object") ctx.theme = raw.theme as AppContext["theme"] & object;
  const u = raw.user as Record<string, unknown> | null | undefined;
  if (u && typeof u === "object" && typeof u.id === "string" && typeof u.displayName === "string") {
    ctx.user = { id: u.id, displayName: u.displayName, ...(typeof u.avatar === "string" ? { avatar: u.avatar } : {}) };
  }
  if (typeof raw.timeZone === "string") ctx.timeZone = raw.timeZone;
  return ctx;
}
