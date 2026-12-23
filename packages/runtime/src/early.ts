// Inserted into an app's HTML when its manifest asks for diagnostics.early (docs/design/01 §5.4): errors that happen
// before the app SDK connects reach the host as window-level diag messages (docs/design/02 §3.1). The SDK takes over
// with globalThis.__graftEarly.stop(), which also hands it what is still buffered.
interface Item { kind: "error" | "unhandledrejection" | "console"; level?: "error" | "warn"; message: string; stack?: string; time: number }

const MAX = 50;
const LIFETIME_MS = 30_000;
const buf: Item[] = [];
let target: string | null = null;
let stopped = false;
let timer = 0;

const parentWin = window.parent !== window ? window.parent : (window.opener as Window | null);
const text = (v: unknown) => String(v instanceof Error ? v.message : v).slice(0, 4096);

function flush() {
  timer = 0;
  if (stopped || !target || !parentWin || buf.length === 0) return;
  parentWin.postMessage({ graft: "diag", items: buf.splice(0, MAX) }, target);
}
function push(item: Item) {
  if (stopped || buf.length >= MAX * 4) return;
  buf.push(item);
  if (!timer) timer = setTimeout(flush, 200) as unknown as number;
}

addEventListener("error", (e) => {
  const ev = e as ErrorEvent;
  if (ev.error !== undefined || ev.message) {
    push({ kind: "error", message: text(ev.error ?? ev.message), ...(ev.error?.stack ? { stack: String(ev.error.stack).slice(0, 4096) } : {}), time: Date.now() });
  } else {
    const t = e.target as { src?: string; href?: string; tagName?: string } | null;
    if (t && t !== (window as unknown)) push({ kind: "error", message: "failed to load " + (t.tagName ?? "resource") + " " + (t.src ?? t.href ?? ""), time: Date.now() });
  }
}, true);
addEventListener("unhandledrejection", (e) => {
  const r = (e as PromiseRejectionEvent).reason;
  push({ kind: "unhandledrejection", message: text(r), ...(r?.stack ? { stack: String(r.stack).slice(0, 4096) } : {}), time: Date.now() });
});
const origError = console.error;
console.error = (...a: unknown[]) => {
  push({ kind: "console", level: "error", message: a.map(text).join(" "), time: Date.now() });
  origError.apply(console, a);
};

fetch("/__graft/env.json").then((r) => r.json()).then((env: { hostOrigins?: string[] }) => {
  const anc = (location as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins?.[0];
  const hosts = env.hostOrigins ?? [];
  target = anc && hosts.includes(anc) ? anc : hosts.length === 1 ? hosts[0]! : null;
  flush();
}).catch(() => undefined);

function stop(): Item[] {
  stopped = true;
  console.error = origError;
  return buf.splice(0);
}
setTimeout(() => { flush(); stopped = true; console.error = origError; }, LIFETIME_MS);
(globalThis as unknown as { __graftEarly: { stop(): Item[] } }).__graftEarly = { stop };
