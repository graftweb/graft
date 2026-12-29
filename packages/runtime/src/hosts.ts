// The host origins of runtime.json "hosts" (docs/design/01 §3.4): "*", an origin, or an origin whose host name starts
// with "*." for every subdomain of a domain, as in the loader page's frame-ancestors.

const ENTRY = /^(https?):\/\/(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/i;
const DEFAULT_PORT: Record<string, string> = { http: "80", https: "443" };

/** Whether s may be listed in runtime.json "hosts": "*", "https://erp.example.com", "https://*.example.com:8443". */
export function isHostEntry(s: string): boolean {
  if (s === "*") return true;
  const m = ENTRY.exec(s);
  return !!m && !(m[2] && m[3]!.startsWith("[")) && (m[4] === undefined || Number(m[4]) <= 65535);
}

const port = (scheme: string, p: string | undefined) => (p === undefined || p === DEFAULT_PORT[scheme] ? "" : String(Number(p)));

/**
 * Whether a host origin (as a browser serializes it) is allowed by hosts. "https://*.example.com" allows
 * https://a.example.com and https://a.b.example.com, not https://example.com; scheme and port must be the same.
 */
export function hostAllowed(hosts: readonly unknown[], origin: string): boolean {
  const o = ENTRY.exec(origin);
  if (!o || o[2]) return false;
  const scheme = o[1]!.toLowerCase();
  const host = o[3]!.toLowerCase();
  for (const h of hosts) {
    if (h === "*" || h === origin) return true;
    if (typeof h !== "string" || !isHostEntry(h)) continue;
    const m = ENTRY.exec(h)!;
    if (m[1]!.toLowerCase() !== scheme || port(scheme, m[4]) !== port(scheme, o[4])) continue;
    const domain = m[3]!.toLowerCase();
    if (m[2] ? host.endsWith("." + domain) : host === domain) return true;
  }
  return false;
}
