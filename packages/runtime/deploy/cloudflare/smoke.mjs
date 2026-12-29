// Checks a deployed runtime origin (docs/design/01 §3.5): node smoke.mjs [domain|origin]
//   node smoke.mjs graftrun.top               a random <key>.graftrun.top over HTTPS
//   node smoke.mjs http://localhost:8787      a local wrangler dev
const arg = process.argv[2] ?? "graftrun.top";
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const key = Array.from(crypto.getRandomValues(new Uint8Array(26)), (b) => B32[b & 31]).join("");
const origin = arg.includes("://") ? arg.replace(/\/$/, "") : "https://" + key + "." + arg;

const checks = [
  ["/__graft/init", 200, { "content-type": /^text\/html/, "content-security-policy": /frame-ancestors/, "cross-origin-embedder-policy": /^require-corp$/, "cache-control": /no-cache/ }],
  ["/some/deep/link?x=1", 200, { "content-type": /^text\/html/, "content-security-policy": /script-src 'self'/ }],
  ["/__graft/sw.js", 200, { "service-worker-allowed": /^\/$/, "content-type": /javascript/, "cache-control": /no-cache/ }],
  ["/__graft/runtime.json", 200, { "content-type": /^application\/json/ }],
  ["/__graft/sdk/app.js", 200, { "content-type": /javascript/ }],
  ["/__graft/early.js", 200, { "content-type": /javascript/ }],
  ["/__graft/history.js", 200, { "content-type": /javascript/ }],
  ["/__graft/context.js", 200, { "content-type": /javascript/ }],
  ["/__graft/missing.js", 404, {}],
];
const common = { "cross-origin-resource-policy": /^cross-origin$/, "x-content-type-options": /^nosniff$/, "origin-agent-cluster": /^\?1$/ };

let failed = 0;
const html = await (await fetch(origin + "/__graft/init")).text().catch(() => "");
const loaderScript = /src="(\/__graft\/init-[0-9a-f]+\.js)"/.exec(html)?.[1];
if (loaderScript) checks.push([loaderScript, 200, { "content-type": /javascript/, "cache-control": /immutable/ }]);
else { console.log("✗ the loader page names no /__graft/init-<hash>.js"); failed++; }

for (const [path, status, want] of checks) {
  const r = await fetch(origin + path, { redirect: "manual" });
  const bad = [];
  if (r.status !== status) bad.push("status " + r.status + " (want " + status + ")");
  for (const [h, re] of Object.entries(status === 200 ? { ...common, ...want } : want)) {
    const v = r.headers.get(h);
    if (v === null || !re.test(v)) bad.push(h + ": " + v);
  }
  // A script must be the script, not the loader page the catch-all answers with.
  if (/javascript/.test(r.headers.get("content-type") ?? "") && (await r.clone().text()).trimStart().startsWith("<")) bad.push("body is HTML");
  if (path === "/__graft/runtime.json" && r.ok) {
    const hosts = (await r.json()).hosts;
    if (!Array.isArray(hosts) || hosts.length === 0) bad.push("runtime.json has no hosts");
  }
  console.log((bad.length ? "✗ " : "✓ ") + path + (bad.length ? "  " + bad.join("; ") : ""));
  failed += bad.length ? 1 : 0;
}
console.log(failed ? failed + " check(s) failed on " + origin : "all checks passed on " + origin);
process.exit(failed ? 1 : 0);
