import type { PackageIndex } from "@graftweb/protocol";
import type { Grant } from "../registry/registry.js";
import { sha256Hex } from "@graftweb/pack/hash";

const B32 = "abcdefghijklmnopqrstuvwxyz234567";

function base32(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/**
 * The host name label of an app's runtime origin (docs/design/01 §3.2): the first 26 base32 characters of
 * SHA-256("graft-origin-v1\0" + appId + "\0" + salt), with the instance key appended for isolation "instance".
 */
export async function originKey(appId: string, salt = "", instanceKey?: string): Promise<string> {
  const input = "graft-origin-v1\0" + appId + "\0" + salt + (instanceKey !== undefined ? "\0" + instanceKey : "");
  const hex = await sha256Hex(new TextEncoder().encode(input));
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return base32(bytes).slice(0, 26);
}

export interface FrameOptions {
  /** Initial route; "/" by default. */
  route?: string;
  grant: Grant;
  isolation?: "app" | "instance";
  instanceKey?: string;
  /** Open the route directly (the runtime origin already holds this package) rather than through the loader. */
  direct?: boolean;
  /** The host page is cross-origin isolated. */
  coi?: boolean;
  /** Open the loader for this operation only: push the package and stop, clear the origin, or check that it can run apps. */
  op?: "prefetch" | "purge" | "probe";
  /**
   * For providers that serve packages themselves (pushesPackages false, docs/design/01 §10.2): the package to serve,
   * its files, and the document policy the service worker would apply.
   */
  pkg?: {
    index: PackageIndex;
    blob(hash: string): Promise<Blob>;
    csp: string;
    hostOrigins: string[];
  };
}

/** Everything needed to create an app's iframe (docs/design/01 §4). */
export interface FrameSpec {
  src: string;
  origin: string;
  sandbox: string;
  allow: string;
  name: string;
  referrerPolicy: "no-referrer";
}

/** Where apps run (docs/design/01 §10). */
export interface RuntimeProvider {
  originFor(appId: string, instanceKey?: string): Promise<string>;
  frameFor(appId: string, opts: FrameOptions): Promise<FrameSpec>;
  /** Whether the host pushes packages to a loader (the service worker runtime) or files are served natively (Tauri). */
  readonly pushesPackages: boolean;
}

export interface SwRuntimeOptions {
  /** Origin template with {app}, such as "https://{app}.graftrun.example". Without {app} every app shares one origin: only for apps that all trust each other. */
  origin: string;
  originSalt?: string;
}

/** A route as a path of the runtime origin: absolute, never protocol-relative. */
export function safeRoute(route: string | undefined): string {
  if (!route || !route.startsWith("/") || route.startsWith("//") || route.includes("\\")) return "/";
  return route;
}

/** The iframe sandbox for a grant: scripts and same origin always (a service worker needs a real origin), the rest as granted; never top navigation. */
export function sandboxFor(g: Grant): string {
  const t = ["allow-scripts", "allow-same-origin"];
  if (g.forms) t.push("allow-forms");
  if (g.modals) t.push("allow-modals");
  if (g.popups) t.push("allow-popups", "allow-popups-to-escape-sandbox");
  if (g.downloads) t.push("allow-downloads");
  return t.join(" ");
}

/** The iframe allow attribute (Permissions Policy) for a grant. */
export function allowFor(g: Grant, coi = false): string {
  const f = [...new Set(g.browser)].filter((x) => /^[a-z][a-z0-9-]*$/.test(x));
  if (coi && g.crossOriginIsolated) f.push("cross-origin-isolated");
  return f.join("; ");
}

/** The service worker runtime on wildcard subdomains (docs/design/01 §10.1). */
export function swRuntime(opts: SwRuntimeOptions): RuntimeProvider {
  const template = opts.origin.replace(/\/+$/, "");
  const cache = new Map<string, Promise<string>>();
  const originFor = (appId: string, instanceKey?: string) => {
    if (!template.includes("{app}")) return Promise.resolve(new URL(template).origin);
    const k = appId + "\0" + (instanceKey ?? "");
    let p = cache.get(k);
    if (!p) cache.set(k, (p = originKey(appId, opts.originSalt ?? "", instanceKey).then((key) => new URL(template.replace("{app}", key)).origin)));
    return p;
  };
  return {
    pushesPackages: true,
    originFor,
    async frameFor(appId, o) {
      const origin = await originFor(appId, o.isolation === "instance" ? o.instanceKey : undefined);
      const route = safeRoute(o.route);
      let src: string;
      if (o.op) src = origin + "/__graft/init?op=" + o.op;
      else if (o.direct) src = origin + route;
      else src = origin + "/__graft/init?to=" + encodeURIComponent(route);
      return { src, origin, sandbox: sandboxFor(o.grant), allow: allowFor(o.grant, o.coi), name: "graft:" + appId, referrerPolicy: "no-referrer" };
    },
  };
}
