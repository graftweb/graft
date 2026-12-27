/**
 * @graftweb/app/history: the history shim of route binding (docs/design/07 §5.2), installed from a module. The
 * runtime puts the same shim first in a bindable app's HTML documents; import this only where a document's own CSP
 * (a <meta http-equiv="Content-Security-Policy">) refuses that script, as the first import of the entry module:
 *
 *   import "@graftweb/app/history";
 *
 * It runs when the module is evaluated, which is early enough for routers that touch history when they are created
 * (vue-router, TanStack Router, react-router), not for one that does so while its own module is evaluated (Solid
 * Router). Nothing happens when the shim is already there or the frame is not bound.
 */
import { installHistoryShim } from "@graftweb/protocol/history-shim";

export type { GraftHistoryShim, HistoryPopEvent } from "@graftweb/protocol/history-shim";

if (typeof window !== "undefined") installHistoryShim(window);
