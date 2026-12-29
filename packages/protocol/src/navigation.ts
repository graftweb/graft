// An app asks the host to navigate its page (docs/design/04 §SDK.4.4): app.navigateHost, policy.onNavigateRequest.
/** Where to: a path of the host page ("/crm/customers/42"), or a route of an app, which the host maps to its URL. */
export type HostNavigationTarget = string | { app: string; route?: string };

export interface NavigateHostOptions {
  /** In a new tab (window.open) rather than the host page itself. */
  newTab?: boolean;
  /** Replace the host's current history entry rather than add one. */
  replace?: boolean;
}
