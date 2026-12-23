/** Who called a method or emitted an event. Written only by the host (docs/design/02 §4.3). */
export type Source = { kind: "host" } | { kind: "app"; appId: string; instanceId: string };

export const HOST_SOURCE: Source = Object.freeze({ kind: "host" }) as Source;

export function isSource(value: unknown): value is Source {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v.kind === "host") return true;
  return v.kind === "app" && typeof v.appId === "string" && typeof v.instanceId === "string";
}

export function appSource(appId: string, instanceId: string): Source {
  return { kind: "app", appId, instanceId };
}

export function sameSource(a: Source, b: Source): boolean {
  if (a.kind === "host" || b.kind === "host") return a.kind === b.kind;
  return a.appId === b.appId && a.instanceId === b.instanceId;
}

/** "host", or the appId. */
export function sourceKey(source: Source): string {
  return source.kind === "host" ? "host" : source.appId;
}
