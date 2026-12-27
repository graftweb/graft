import type { AppId, InstanceId, Unsubscribe } from "../deps.js";

/** One binding's record in a host history entry, under history.state.graft.b[key]. */
export interface GraftSlot {
  /** The app the entry was made for. */
  app: AppId;
  /**
   * Names this write of the slot. A slot copied to a new entry keeps it, so a traversal that leaves it as it was is
   * no change for its binding; the sessionStorage side table keys by it too.
   */
  id: string;
  /** The app route of the entry (app space, encoded). */
  route: string;
  /** The app's history state, inline (up to 64 KiB). */
  state?: unknown;
  /** The app's history state is in the host page's sessionStorage under this key (64 KiB to 1 MiB). */
  ref?: string;
  /** Where the app was scrolled when it left the entry. */
  scroll?: { x: number; y: number };
  /** The entry's index in the joint session history. */
  i: number;
}

/** Graft's whole object in a host entry (history.state.graft): a slot per binding key. Adapters store it as given. */
export interface GraftEntryState {
  v: 2;
  b: Record<string, GraftSlot>;
}

/** A host location, encoded as the URL parser serializes it. */
export interface HostLocation {
  pathname: string;
  search: string;
  hash: string;
  /** history.state.graft of the current entry, if any. */
  state?: GraftEntryState;
}

export type HostNavigationKind = "traverse" | "push" | "replace" | "unknown";

/** How a binding reaches the host's router. */
export interface HostHistoryAdapter {
  /** The current host location and the graft state of its entry. */
  current(): HostLocation;
  /** Make an entry, or replace the current one; url is a same-origin path. state is stored in the entry as given and returned on traversal. */
  navigate(url: string, opts: { replace: boolean; state?: GraftEntryState }): void | Promise<void>;
  /**
   * Called after each committed location change (a change a host guard cancelled is not reported), not for the
   * initial one; the adapter's own navigate is reported too. kind "unknown" is handled as a traversal.
   */
  listen(fn: (loc: HostLocation, kind: HostNavigationKind) => void): Unsubscribe;
  /** Default window.history.go(delta). */
  go?(delta: number): void;
  /** Whether entries keep the graft state; false: the binding keeps app state in sessionStorage only. */
  readonly stateful?: boolean;
  /** Undo what the adapter installed; a binding calls it when it is released. */
  dispose?(): void;
}

interface CommonBindOptions {
  /** Default historyAdapter(). */
  adapter?: HostHistoryAdapter;
  /** The app route prefix that is mapped; default "/". */
  scope?: string;
  /** Where the hash belongs: default "app" for path bindings; param bindings put the app's hash into the parameter value. */
  hash?: "app" | "host";
  /** No history shim in the app's documents: "mirror" (default) follows its reported route by replace; "refuse" fails the binding. */
  fallback?: "mirror" | "refuse";
  /** Let the app's go() leave the entries bindings made. Default false. */
  allowLeave?: boolean;
  /**
   * How the app follows a change of the host entry that carries no app state (the host's own navigations, entries
   * whose state was lost): "pop" (default) puts the route in place and dispatches popstate; "reload" loads the route
   * in the frame in place (no history entry). Routers that drive traversals by their own history state, such as
   * Next.js and SvelteKit, need "reload" when the app does not handle navigations through the SDK (app.onNavigate).
   */
  hostNavigation?: "pop" | "reload";
  /** Mirror the app's document title. Default false. */
  title?: boolean;
  /** Refuse app routes (app space, canonical) for the host URL. */
  filter?(route: string): boolean;
}
export interface PathBindOptions extends CommonBindOptions {
  /** The host path prefix the app owns, e.g. "/products". */
  path: string;
  /** "app" (default): the search belongs to the app, hostParams aside; "host": app routes carry no search. */
  search?: "app" | "host";
  /** Host query parameters (a trailing "*" matches a prefix); app parameters of these names get paramPrefix. */
  hostParams?: string[];
  /** Default "app.". */
  paramPrefix?: string;
  trailingSlash?: "never" | "always";
}
export interface ParamBindOptions extends CommonBindOptions {
  /** The host query parameter that carries the app route. */
  param: string;
}
export type BindOptions = PathBindOptions | ParamBindOptions;

/** A binding as the host sees it (instance.binding, host.bindings). */
export interface Binding {
  readonly mode: "path" | "param";
  /** "path:/products" or "param:panel": unique on the page. */
  readonly key: string;
  readonly instanceId: InstanceId;
  readonly appId: AppId;
  /** The app route of the current host entry. */
  readonly route: string;
  /** The host URL for an app route; null when it cannot map (outside scope, refused). */
  hostUrlFor(route: string): string | null;
  /** The app route for a host URL; null when the URL is not this binding's. */
  routeFor(url: string): string | null;
  /** End the binding; the host URL stays as it is. */
  release(): void;
}
