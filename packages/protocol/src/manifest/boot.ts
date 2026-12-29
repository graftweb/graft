import type { CompiledHeaderRule, CompiledRoutes, FileEntry, Hash } from "./types.js";

/**
 * The loader's methods on the host (docs/design/01 §5.3): reserved graft.boot.*, open only to channels of role "loader".
 */
export const BOOT_METHODS = {
  begin: "graft.boot.begin",
  blobs: "graft.boot.blobs",
  ready: "graft.boot.ready",
  error: "graft.boot.error",
} as const;

export interface BootBeginRequest {
  /** Version of @graftweb/runtime serving the loader. */
  runtime: string;
  /** Packages (contentHash) whose files the runtime origin's cache already holds completely. */
  have: Hash[];
  /** What the loader was opened for. */
  op: "load" | "prefetch" | "purge" | "probe";
  sw: "active" | "installing" | "unsupported";
}

/** Response headers the service worker adds, decided by the host from its policy and the app's grant. */
export interface BootPolicy {
  /** Content-Security-Policy of the app's HTML documents. */
  csp: string;
  /** Cross-Origin-Embedder-Policy of HTML documents when the host is cross-origin isolated. */
  coep?: "credentialless" | "require-corp";
  /** Send Cross-Origin-Resource-Policy: cross-origin (a cross-origin isolated host embeds the app). */
  corp: boolean;
  /** Insert /__graft/early.js into HTML documents: errors before the app connects reach the host (manifest diagnostics.early). */
  early?: boolean;
  /** Insert /__graft/history.js into HTML documents: the app can be bound to a host URL (manifest routing.bindable). */
  history?: boolean;
  /**
   * The frame carries the app's CSP in its csp attribute (CSP Embedded Enforcement): a document's own CSP must still
   * subsume it, so the service worker adds no nonce of its own to it.
   */
  embedded?: boolean;
}

/** Capabilities of a runtime origin, listed in env.json's caps. */
export const RUNTIME_CAPS = {
  /** Serves /__graft/history.js and inserts it when the boot policy says history. */
  history: "history",
} as const;

/** What /__graft/env.json answers. */
export interface RuntimeEnv {
  hostOrigins: string[];
  appId: string;
  version: string;
  contentHash: Hash;
  runtimeVersion: string;
  /** What this runtime origin can do (RUNTIME_CAPS); absent from runtimes older than route binding. */
  caps?: string[];
}

export interface BootPlan {
  appId: string;
  version: string;
  contentHash: Hash;
  entry: string;
  routes: CompiledRoutes;
  /** Header rules without Content-Type (already applied to files). */
  headers: CompiledHeaderRule[];
  files: Record<string, FileEntry>;
  policy: BootPolicy;
  env: RuntimeEnv;
}

export interface BootReady {
  contentHash: Hash;
  /** The loader cleared the origin (op "purge") instead of storing the package. */
  purged?: boolean;
  /** Op "probe": the service worker and the cache work here; no package was asked for (contentHash ""). */
  probe?: boolean;
  /**
   * Where the loader goes next (a path of its origin): the host may take the frame there itself, after it changed the
   * frame's attributes, and answer navigated (BootReadyAnswer). The loader navigates only when it did not.
   */
  navigate?: string;
}

/** The host's answer to graft.boot.ready. */
export interface BootReadyAnswer {
  /** The host navigated the frame to BootReady.navigate itself: the loader does not. */
  navigated?: boolean;
}

export interface BootErrorReport {
  code: string;
  reason?: string;
  message: string;
}
