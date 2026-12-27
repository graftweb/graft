import type { GraftEntryState, HostLocation, HostNavigationKind } from "../types.js";

export type Listener = (loc: HostLocation, kind: HostNavigationKind) => void;

const isEntryState = (v: unknown): v is GraftEntryState =>
  typeof v === "object" && v !== null && (v as { v?: unknown }).v === 2 && typeof (v as { b?: unknown }).b === "object" && (v as { b?: unknown }).b !== null;

/** Graft's part of an entry state, if it has one. */
export function graftStateOf(entryState: unknown): GraftEntryState | undefined {
  const g = typeof entryState === "object" && entryState !== null ? (entryState as { graft?: unknown }).graft : undefined;
  return isEntryState(g) ? g : undefined;
}

/** The entry state with Graft's part set, the other keys of the current one kept. */
export function withGraftState(entryState: unknown, graft: GraftEntryState | undefined): Record<string, unknown> {
  const base = typeof entryState === "object" && entryState !== null && !Array.isArray(entryState) ? { ...(entryState as Record<string, unknown>) } : {};
  if (graft === undefined) delete base.graft;
  else base.graft = graft;
  return base;
}

export const locationOf = (w: Window, state: unknown): HostLocation => {
  const loc: HostLocation = { pathname: w.location.pathname, search: w.location.search, hash: w.location.hash };
  const g = graftStateOf(state);
  if (g) loc.state = g;
  return loc;
};

