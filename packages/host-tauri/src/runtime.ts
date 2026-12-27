import { GraftError, RUNTIME_CAPS } from "@graftweb/protocol";
import { allowFor, originKey, safeRoute, sandboxFor } from "@graftweb/host";
import type { FrameOptions, FrameSpec, RuntimeProvider } from "@graftweb/host";
import { asError, cmd, tauriInvoke, type Invoke } from "./invoke.js";

export interface TauriRuntimeOptions {
  invoke?: Invoke;
  originSalt?: string;
  /** Files per put batch, bytes per file are sent raw. */
  concurrency?: number;
  /**
   * What apps' origins look like. "scheme": graft://<key> (macOS, iOS, Linux, whose webviews keep a custom scheme's
   * authority). "localhost": http(s)://graft.<key>.localhost (Windows, Android, where Tauri serves custom schemes as
   * http(s)://<scheme>.localhost and hands the protocol every host that starts with "graft."; https when the host page
   * is, as with Tauri's useHttpsScheme). Default: by platform.
   */
  origins?: "scheme" | "localhost";
}

/**
 * Apps on Tauri's graft protocol (docs/design/01 §10.2): every app on an origin of its own, served by the plugin from
 * its package store; no loader, no service worker. Hand it to createHost as runtime.provider. The origin is
 * graft://<key> on macOS, iOS and Linux, and http(s)://graft.<key>.localhost on Windows and Android (options.origins).
 */
export function tauriRuntime(opts: TauriRuntimeOptions = {}): RuntimeProvider {
  const invoke = tauriInvoke(opts.invoke);
  const keyOf = (appId: string, instanceKey?: string) => originKey(appId, opts.originSalt ?? "", instanceKey);
  const g = globalThis as { navigator?: { userAgent?: string }; location?: { protocol?: string } };
  const style = opts.origins ?? (/Windows|Android/.test(g.navigator?.userAgent ?? "") ? "localhost" : "scheme");
  const http = g.location?.protocol === "https:" ? "https" : "http";
  const originOf = (key: string) => (style === "scheme" ? "graft://" + key : http + "://graft." + key + ".localhost");

  async function push(o: NonNullable<FrameOptions["pkg"]>): Promise<void> {
    const hashes = [...new Set(Object.values(o.index.files).map((f) => f.h))];
    const have = await invoke<boolean[]>(cmd("pkg_have"), { hashes }).catch((e) => { throw asError(e); });
    const missing = hashes.filter((_, i) => !have[i]);
    const n = Math.max(1, opts.concurrency ?? 4);
    for (let i = 0; i < missing.length; i += n) {
      await Promise.all(missing.slice(i, i + n).map(async (h) => {
        const bytes = new Uint8Array(await (await o.blob(h)).arrayBuffer());
        await invoke(cmd("pkg_put"), bytes, { headers: { "x-graft-sha256": h } }).catch((e) => { throw asError(e); });
      }));
    }
  }

  return {
    pushesPackages: false,
    async originFor(appId, instanceKey) {
      return originOf(await keyOf(appId, instanceKey));
    },
    async frameFor(appId, o): Promise<FrameSpec> {
      if (!o.pkg) throw new GraftError("E_RUNTIME_UNSUPPORTED", "tauriRuntime needs the package to serve (FrameOptions.pkg)");
      const key = await keyOf(appId, o.isolation === "instance" ? o.instanceKey : undefined);
      const origin = originOf(key);
      const i = o.pkg.index;
      await push(o.pkg);
      const binding = {
        appId: i.appId, version: i.version, contentHash: i.contentHash,
        routes: i.manifest.routes,
        headers: i.manifest.headers
          .map((h) => ({ source: h.source, headers: Object.fromEntries(Object.entries(h.headers).filter(([k]) => k !== "content-type")) }))
          .filter((h) => Object.keys(h.headers).length > 0),
        files: i.files,
        csp: o.pkg.csp,
        env: { hostOrigins: o.pkg.hostOrigins, appId: i.appId, version: i.version, contentHash: i.contentHash, runtimeVersion: "tauri", caps: [RUNTIME_CAPS.history] },
        // The runtime's scripts in HTML documents, as the service worker inserts them.
        early: i.manifest.diagnostics.early,
        history: i.manifest.routing.bindable,
      };
      await invoke(cmd("pkg_bind"), { key, binding }).catch((e) => { throw asError(e); });
      return { src: origin + safeRoute(o.route), origin, sandbox: sandboxFor(o.grant), allow: allowFor(o.grant, o.coi), name: "graft:" + appId, referrerPolicy: "no-referrer" };
    },
  };
}
