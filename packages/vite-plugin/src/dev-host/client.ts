/**
 * The simulated host of /__graft/dev: the app in an iframe of this page, connected
 * through a real router; stub host methods, a message log, and forms to call the
 * app's methods and emit host events. Runs in the browser.
 */
import * as host from "@graft/host";
import { createRouter, type ChannelEvent } from "@graft/host/rpc";

export interface DevStubs {
  /** Host methods the app may call, by full name. */
  methods?: Record<string, (...args: any[]) => unknown>;
  /** What the app sees as app.context (params, route, locale, theme). */
  context?: Record<string, unknown>;
}

const INSTANCE = "dev-1";

const css = `
  body { margin: 0; font: 13px system-ui, sans-serif; display: grid; grid-template-columns: 1fr 380px; height: 100vh; }
  iframe { border: 0; width: 100%; height: 100%; background: #fff; }
  aside { border-left: 1px solid #ddd; display: flex; flex-direction: column; min-height: 0; background: #fafafa; }
  aside header { padding: 8px 10px; border-bottom: 1px solid #ddd; }
  aside header b { font-size: 14px; }
  aside section { padding: 8px 10px; border-bottom: 1px solid #ddd; }
  aside input, aside textarea { width: 100%; box-sizing: border-box; font: 12px ui-monospace, monospace; margin: 2px 0; }
  aside button { margin: 2px 4px 2px 0; }
  #log { flex: 1; overflow: auto; margin: 0; padding: 6px 10px; font: 11px ui-monospace, monospace; white-space: pre-wrap; }
  .in { color: #036; } .out { color: #630; } .err { color: #b00; } .note { color: #666; }
  #state { float: right; color: #666; }
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...children);
  return e;
}

function summary(data: unknown): string {
  const m = data as Record<string, unknown> | null;
  if (!m || typeof m !== "object") return String(data);
  const parts = [String(m.t)];
  if (m.m) parts.push(String(m.m));
  if (m.ev) parts.push(String(m.ev));
  if ("a" in m) parts.push(JSON.stringify(m.a)?.slice(0, 200) ?? "");
  if ("p" in m) parts.push(JSON.stringify(m.p)?.slice(0, 200) ?? "");
  return parts.join(" ");
}

export function startDevHost(options: { manifest: Record<string, unknown>; stubs: DevStubs }): void {
  const { manifest, stubs } = options;
  const appId = String(manifest.id);
  const version = String(manifest.version ?? "0.0.0");
  const entry = typeof manifest.entry === "string" ? manifest.entry : "/";

  document.head.append(el("style", {}, css));
  const frame = el("iframe", { title: appId, allow: "clipboard-write; fullscreen" });
  const log = el("pre", { id: "log" });
  const state = el("span", { id: "state" }, "loading");
  const write = (cls: string, text: string) => {
    log.append(el("div", { class: cls }, `${new Date().toLocaleTimeString()} ${text}`));
    log.scrollTop = log.scrollHeight;
  };

  const router = createRouter({
    window,
    debug: true,
    hostOrigin: location.origin,
    logger: {
      debug: (message: string, data?: unknown) => {
        if (message.startsWith("←") && data && (data as { t?: string }).t !== "pong") write("in", "← " + summary(data));
      },
      warn: (message: string, data?: unknown) => write("err", message + (data === undefined ? "" : " " + summary(data))),
    },
  });

  // What the app SDK reports to every host.
  router.expose("graft.app.title", (title: string) => {
    document.title = `${title} · Graft dev host`;
  });
  router.expose("graft.app.route", (route: string) => write("note", "route " + route));
  router.expose("graft.app.exit", () => write("note", "the app asked to exit"));
  router.expose("graft.app.diag", (items: unknown[]) => {
    for (const i of items as { message?: string }[]) write("err", "app error: " + (i.message ?? JSON.stringify(i)));
  });
  for (const [name, fn] of Object.entries(stubs.methods ?? {})) {
    router.expose(name, async (...args: unknown[]) => {
      write("out", `→ ${name}(${JSON.stringify(args.slice(0, -1)).slice(1, -1)})`);
      return fn(...args);
    });
  }

  // Storage: an in-memory service when this build of @graft/host has one.
  const createStorageService = (host as Record<string, unknown>).createStorageService as ((o: Record<string, unknown>) => unknown) | undefined;
  const memoryBackend = (host as Record<string, unknown>).memoryBackend as (() => unknown) | undefined;
  if (createStorageService && memoryBackend) {
    try {
      createStorageService({ backend: memoryBackend(), router, resolveApp: () => ({ storage: manifest.storage }) });
      write("note", "storage: in memory (lost on reload)");
    } catch (e) {
      write("err", "storage unavailable: " + String(e));
    }
  } else {
    write("note", "storage: not available in this build of the dev host");
  }

  router.onChannel(INSTANCE, (e: ChannelEvent) => {
    if (e.type === "connected") state.textContent = `connected (${e.role}, document ${e.docSeq})`;
    if (e.type === "ready") state.textContent = `ready (document ${e.docSeq})`;
    if (e.type === "disconnected") state.textContent = "disconnected: " + e.reason;
    if (e.type === "diag") for (const i of e.items) write("err", "early error: " + i.message);
  });

  const context = () => ({
    appId,
    instanceId: INSTANCE,
    version,
    params: {},
    route: entry,
    host: { name: "Graft dev host", sdkVersion: host.VERSION },
    diagnostics: manifest.diagnostics ?? { errors: true, console: false },
    ...stubs.context,
  });

  const method = el("input", { placeholder: "app method, e.g. orders.get" });
  const args = el("textarea", { rows: "2", placeholder: "arguments as a JSON array, e.g. [\"42\"]" });
  const eventName = el("input", { placeholder: "host event, e.g. demo.orderChanged" });
  const payload = el("textarea", { rows: "2", placeholder: "payload as JSON" });
  const parse = (t: HTMLTextAreaElement, fallback: unknown) => (t.value.trim() ? JSON.parse(t.value) : fallback);
  const run = async (label: string, f: () => Promise<unknown> | unknown) => {
    try {
      write("out", label);
      const r = await f();
      if (r !== undefined) write("in", "= " + JSON.stringify(r));
    } catch (e) {
      write("err", label + " failed: " + ((e as { code?: string }).code ?? "") + " " + (e as Error).message);
    }
  };
  const button = (text: string, onclick: () => void) => {
    const b = el("button", {}, text);
    b.onclick = onclick;
    return b;
  };

  document.body.append(
    frame,
    el(
      "aside",
      {},
      el("header", {}, el("b", {}, appId), " ", version, state),
      el(
        "section",
        {},
        method,
        args,
        button("Call", () => void run(`call ${method.value}`, () => router.call(appId, method.value, parse(args, []) as unknown[]))),
      ),
      el(
        "section",
        {},
        eventName,
        payload,
        button("Emit", () => void run(`emit ${eventName.value}`, () => router.emit(eventName.value, parse(payload, null)))),
        button("Emit and await", () => void run(`emit ${eventName.value} (await)`, () => router.emit(eventName.value, parse(payload, null), { await: true, cancelable: true }))),
      ),
      el(
        "section",
        {},
        button("Reload app", () => frame.contentWindow?.location.reload()),
        button("Suspend", () => void run("suspend", () => router.emit("graft.lifecycle.suspend", {}, { await: true, to: INSTANCE }))),
        button("Resume", () => void run("resume", () => router.emit("graft.lifecycle.resume", {}, { to: INSTANCE }))),
        button("Clear log", () => log.replaceChildren()),
      ),
      log,
    ),
  );

  router.attach({ instanceId: INSTANCE, appId, version, window: frame.contentWindow, origin: location.origin, context, frame });
  frame.src = entry;
}
