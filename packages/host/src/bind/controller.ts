import type { Logger } from "../deps.js";
import { HostBinding, type BindingDiagnostics, type BindingLogEntry, type NavigateInfo } from "./binding.js";
import { browserBindEnv, type BindEnv } from "./env.js";
import { BindingTable } from "./table.js";
import type { BindOptions, HostHistoryAdapter } from "./types.js";

export interface BindingControllerOptions {
  appId: string;
  instanceId: string;
  /** The app's runtime origin: the only target of the binding's messages. */
  origin: string;
  /** The app's iframe. Give it controller.frameName() before it is in the document; the binding updates it. */
  frame: { name: string; readonly contentWindow: unknown };
  /** The binding's options; adapter is required unless defaultAdapter is given. */
  options: BindOptions;
  defaultAdapter?: () => HostHistoryAdapter;
  /** Default browserBindEnv(window). */
  env?: BindEnv;
  /** Bindings of the same page share one table (uniqueness, go clamping). */
  table?: BindingTable;
  logger?: Logger;
  /** How long a new frame may take to say ready before the binding falls back. Default 5000. */
  shimTimeoutMs?: number;
  onRoute?(route: string, info: NavigateInfo): void;
  /** The document's title, as the shim reports it. */
  onTitle?(title: string): void;
  onLog?(entry: BindingLogEntry): void;
}

export interface BindingController {
  readonly binding: HostBinding;
  /** The frame name for a new document: graft:<appId> and the seed of the current entry. */
  frameName(): string;
  /** A window-level history message from the frame (check e.source and e.origin first). */
  receive(data: unknown): void;
  /** Call when a new iframe is created for the app, and on each of its load events. */
  frameCreated(): void;
  frameLoaded(): void;
  diagnostics(): BindingDiagnostics;
  dispose(): void;
}

/**
 * A binding without a GraftHost (Graft's own tooling: the Vite plugin's simulated host). host.mount({ bind }) does
 * the same for an AppInstance.
 */
export function createBindingController(o: BindingControllerOptions): BindingController {
  const env = o.env ?? browserBindEnv();
  const table = o.table ?? new BindingTable(env);
  const logger = o.logger ?? console;
  const binding = new HostBinding(
    {
      table,
      logger,
      defaultAdapter: () => {
        if (!o.defaultAdapter) throw new TypeError("createBindingController: options.adapter is required");
        return o.defaultAdapter();
      },
      shimTimeoutMs: o.shimTimeoutMs ?? 5000,
      ...(o.onLog ? { onLog: o.onLog } : {}),
    },
    {
      id: o.instanceId,
      appId: o.appId,
      postHistory(msg) {
        const w = o.frame.contentWindow as { postMessage?(m: unknown, origin: string): void } | null;
        if (!w?.postMessage) return false;
        w.postMessage(msg, o.origin);
        return true;
      },
      setFrameName(name) {
        o.frame.name = name;
      },
      replaceLocation(route) {
        const w = o.frame.contentWindow as { location?: { replace(url: string): void } } | null;
        w?.location?.replace(o.origin + (route.startsWith("/") && !route.startsWith("//") ? route : "/"));
      },
      routed(route, info) {
        o.onRoute?.(route, info);
      },
      reportTitle(title) {
        o.onTitle?.(title);
        binding.titled(title);
      },
    },
    o.options,
  );
  return {
    binding,
    frameName: () => binding.frameName(),
    receive: (data) => binding.receive(data),
    frameCreated: () => binding.frameCreated(),
    frameLoaded: () => binding.frameLoaded(),
    diagnostics: () => binding.diagnostics(),
    dispose: () => binding.release(),
  };
}
