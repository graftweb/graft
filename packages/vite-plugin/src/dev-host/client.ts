/**
 * The simulated host of /__graft/dev: the app in an iframe of this page, connected
 * through a real router; stub host methods, a message log, forms to call the
 * app's methods and emit host events, and one to change the host's context (theme,
 * locale, params) as host.setContext() does. Runs in the browser.
 */
import { VERSION, originKey } from "@graftweb/host";
import { FRAME_NAME_PREFIX, frameContextOf, withFrameContext } from "@graftweb/protocol";
import { historyAdapter } from "@graftweb/host/bind";
import { createBindingController, createRouter, createStorageService, type BindingController, type ChannelEvent } from "@graftweb/host/internal";

export interface DevStubs {
  /** Host methods the app may call, by full name. */
  methods?: Record<string, (...args: any[]) => unknown>;
  /** What the app sees as app.context (params, route, locale, theme). */
  context?: Record<string, unknown>;
}

const INSTANCE = "dev-1";

const css = `
  body { margin: 0; font: 13px system-ui, sans-serif; display: grid; grid-template-columns: 1fr 380px; height: 100vh; }
  iframe { border: 0; width: 100%; height: 100%; background: Canvas; }
  aside { border-left: 1px solid #ddd; display: flex; flex-direction: column; min-height: 0; background: #fafafa; color: #111; color-scheme: light; }
  aside header { padding: 8px 10px; border-bottom: 1px solid #ddd; }
  aside header b { font-size: 14px; }
  aside section { padding: 8px 10px; border-bottom: 1px solid #ddd; }
  aside select { font: inherit; margin: 2px 0; }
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

export interface DevHostOptions {
  manifest: Record<string, unknown>;
  stubs: DevStubs;
  /** Where the app runs: its own origin {app}.localhost, or this page's. */
  appOrigin?: "subdomain" | "same";
  /** The frame's attributes as a host gives them for the app's grant (absent when the manifest is not valid). */
  frame?: { sandbox: string; allow: string; csp: string };
  /** Bind the app's routes to this page's URL (path below /__graft/dev, or a query parameter). */
  bind?: Record<string, unknown>;
}

export async function startDevHost(options: DevHostOptions): Promise<void> {
  const { manifest, stubs } = options;
  const appId = String(manifest.id);
  const version = String(manifest.version ?? "0.0.0");
  const entry = typeof manifest.entry === "string" ? manifest.entry : "/";
  // {app}.localhost resolves to this machine in browsers; other names (a LAN address) have no such subdomains.
  const own = options.appOrigin !== "same" && location.hostname === "localhost" && !!options.frame;
  const origin = own ? `${location.protocol}//${await originKey(appId)}.localhost${location.port ? ":" + location.port : ""}` : location.origin;

  document.head.append(el("style", {}, css));
  const frame = el("iframe", { title: appId, allow: "clipboard-write; fullscreen" });
  if (own && options.frame) {
    frame.setAttribute("sandbox", options.frame.sandbox);
    frame.setAttribute("allow", options.frame.allow);
    frame.setAttribute("csp", options.frame.csp);
    frame.referrerPolicy = "no-referrer";
  }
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

  // Storage in memory: the app's domains (and the shared ones it declares) live as long as this page.
  try {
    await createStorageService({
      backend: "memory",
      router,
      broadcast: null,
      resolveApp: () => (manifest.storage ? { storage: manifest.storage as never } : {}),
    });
    write("note", "storage: in memory (lost when this page reloads)");
  } catch (e) {
    write("err", "storage unavailable: " + String(e));
  }
  if (own) write("note", "the app runs on its own origin, " + origin);
  else if (options.appOrigin !== "same") write("note", "the app runs on this page's origin: open the dev host on localhost to run it on its own");

  // Route binding: this page's URL owns the app's history, as a bound host page's does.
  let binding: BindingController | undefined;
  if (options.bind) {
    if ((manifest.routing as { bindable?: unknown } | undefined)?.bindable !== true) {
      write("err", 'dev.bind: the manifest does not say "routing": { "bindable": true }; the app runs unbound');
    } else {
      try {
        binding = createBindingController({
          appId,
          instanceId: INSTANCE,
          origin,
          frame,
          options: options.bind as never,
          defaultAdapter: () => historyAdapter(),
          onTitle: (title) => (document.title = title + " · Graft dev host"),
          onRoute: (route, info) => write("note", `route ${route} (${info.kind}${info.hostUrl ? " → " + info.hostUrl : ""})`),
          onLog: (e) =>
            write(
              e.diag ? "err" : e.dir === "in" ? "in" : e.dir === "out" ? "out" : "note",
              `history ${e.dir === "in" ? "←" : e.dir === "out" ? "→" : "host"} ${e.t}${e.delta === undefined ? "" : " " + e.delta}${e.route === undefined ? "" : " " + e.route}${e.seq === undefined ? "" : " seq " + e.seq}${e.ack === undefined ? "" : " ack " + e.ack}${e.diag ? " (" + e.diag + ")" : ""}`,
            ),
        });
        // The seed goes in the frame's name before the frame is in the document.
        frame.name = binding.frameName();
        write("note", `bound: ${binding.binding.key}; the app's route follows this page's URL`);
      } catch (e) {
        write("err", "dev.bind: " + String((e as Error)?.message ?? e));
      }
    }
  }

  router.onChannel(INSTANCE, (e: ChannelEvent) => {
    if (e.type === "history") binding?.receive(e.data);
    if (e.type === "connected") state.textContent = `connected (${e.role}, document ${e.docSeq})`;
    if (e.type === "ready") state.textContent = `ready (document ${e.docSeq})`;
    if (e.type === "disconnected") state.textContent = "disconnected: " + e.reason;
    if (e.type === "diag") for (const i of e.items) write("err", "early error: " + i.message);
  });

  // The host's context as graft.dev.ts gives it, then as the panel changes it.
  const live: Record<string, unknown> = { params: {}, ...stubs.context };
  const context = () => ({
    appId,
    instanceId: INSTANCE,
    version,
    route: binding ? binding.binding.route : entry,
    host: { name: "Graft dev host", sdkVersion: VERSION },
    binding: binding ? { mode: binding.binding.mode } : null,
    diagnostics: manifest.diagnostics ?? { errors: true, console: false },
    ...live,
  });
  // The theme and locale before the app connects, as a host gives them (the runtime's context.js reads them): in the
  // frame name for the frame's next document, and as the frame's color-scheme now.
  const early = () => {
    const ctx = frameContextOf(live as Parameters<typeof frameContextOf>[0]);
    frame.name = withFrameContext(binding?.frameName() ?? FRAME_NAME_PREFIX + appId, ctx);
    frame.style.colorScheme = ctx?.theme ?? "";
  };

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

  const theme = live.theme as { mode?: string; tokens?: Record<string, string> } | undefined;
  const mode = el("select", { "aria-label": "theme" }, el("option", { value: "" }, "no theme"), el("option", { value: "light" }, "light"), el("option", { value: "dark" }, "dark"));
  mode.value = theme?.mode ?? "";
  const tokens = el("textarea", { rows: "2", placeholder: 'theme tokens as a JSON object, e.g. {"primary":"#2563eb"}' });
  tokens.value = theme?.tokens ? JSON.stringify(theme.tokens) : "";
  const locale = el("input", { placeholder: "locale, e.g. zh-CN" });
  locale.value = typeof live.locale === "string" ? live.locale : "";
  const params = el("textarea", { rows: "2", placeholder: "params as a JSON object" });
  params.value = JSON.stringify(live.params ?? {});
  // What host.setContext() does: the frame's color-scheme and name, and a graft.context event to the connected app.
  const setContext = () =>
    void run("setContext", () => {
      const t = parse(tokens, undefined) as Record<string, string> | undefined;
      const p = parse(params, {}) as Record<string, unknown>;
      if (mode.value) live.theme = { mode: mode.value, ...(t ? { tokens: t } : {}) };
      else delete live.theme;
      if (locale.value.trim()) live.locale = locale.value.trim();
      else delete live.locale;
      live.params = p;
      early();
      write("note", "context: " + JSON.stringify({ theme: live.theme ?? null, locale: live.locale ?? null, params: p }));
      return router.emit("graft.context", context(), { to: INSTANCE });
    });
  mode.onchange = setContext;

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
      el("section", {}, mode, " ", locale, tokens, params, button("Set context", setContext)),
      el(
        "section",
        {},
        button("Reload app", () => (own ? (frame.src = frame.src) : frame.contentWindow?.location.reload())),
        button("Suspend", () => void run("suspend", () => router.emit("graft.lifecycle.suspend", {}, { await: true, to: INSTANCE }))),
        button("Resume", () => void run("resume", () => router.emit("graft.lifecycle.resume", {}, { to: INSTANCE }))),
        button("Clear log", () => log.replaceChildren()),
      ),
      log,
    ),
  );

  early();
  router.attach({ instanceId: INSTANCE, appId, version, window: frame.contentWindow, origin, context, frame });
  const start = binding ? binding.binding.route : entry;
  frame.src = own ? origin + start : start;
  if (binding) {
    const b = binding;
    frame.addEventListener("load", () => b.frameLoaded());
    b.frameCreated();
  }
}
