/**
 * A debugging panel for Graft hosts: instances and their timings, channels and calls in flight, subscriptions and
 * interest, the message log, route bindings and their history messages, storage domains and leases, the apps'
 * errors, and the capability description.
 * It reads the host (host.diagnostics(), inspect(), trace(), storage, describe()) and changes nothing but what its
 * buttons do. Load it on demand: it is not part of @graftweb/host.
 *
 *   const { mountDevtools } = await import("@graftweb/devtools");
 *   mountDevtools(host);            // Ctrl+Shift+G opens and closes it
 */
import type { AppInstance, GraftHost, TraceEntry } from "@graftweb/host";

export interface DevtoolsOptions {
  /** Render inside this element instead of a floating panel. */
  container?: HTMLElement;
  /** The key that opens and closes it, such as "Ctrl+Shift+G" (default); false for none. */
  hotkey?: string | false;
  /** Open at once (default: true with a container, false floating). */
  open?: boolean;
  /** How often an open panel refreshes, ms (default 1000). */
  refreshMs?: number;
  /** Messages kept in the log (default 500). */
  maxMessages?: number;
}

export interface Devtools {
  open(): void;
  close(): void;
  toggle(): void;
  readonly isOpen: boolean;
  /** The tab shown. */
  show(tab: TabName): void;
  dispose(): void;
}

export type TabName = "instances" | "calls" | "subscriptions" | "messages" | "bindings" | "storage" | "errors" | "capabilities";
const TABS: [TabName, string][] = [
  ["instances", "Instances"],
  ["calls", "Calls"],
  ["subscriptions", "Subscriptions"],
  ["messages", "Messages"],
  ["bindings", "Bindings"],
  ["storage", "Storage"],
  ["errors", "Errors"],
  ["capabilities", "Capabilities"],
];

/** What host.diagnostics().bindings reports about one route binding (docs/design/07 §9.7). */
interface BindingInfo {
  key: string;
  mode: string;
  appId: string;
  instanceId: string;
  route: string;
  hostUrl: string;
  entries?: number;
  shim?: string;
  messages?: { at: number; dir: "in" | "out"; t: string; route?: string; seq?: number; ack?: number; delta?: number; dropped?: string; note?: string }[];
}

interface AppError {
  at: number;
  appId: string;
  instanceId: string;
  kind: string;
  message: string;
  stack?: string;
}

const STYLE = `
:host { all: initial; }
.panel { font: 12px/1.4 ui-sans-serif, system-ui, sans-serif; color: #1d1d1f; background: #fff; border: 1px solid #c9c9cf;
  display: flex; flex-direction: column; min-height: 0; box-sizing: border-box; }
.floating { position: fixed; right: 12px; bottom: 12px; width: min(760px, calc(100vw - 24px)); height: min(460px, 60vh);
  z-index: 2147483000; box-shadow: 0 8px 24px rgba(0,0,0,.18); border-radius: 8px; overflow: hidden; resize: both; }
.inline { width: 100%; height: 100%; }
header { display: flex; align-items: center; gap: 2px; padding: 4px 6px; background: #f3f3f6; border-bottom: 1px solid #ddd; flex-wrap: wrap; }
header b { margin-right: 8px; }
button { font: inherit; border: 1px solid #c9c9cf; background: #fff; border-radius: 4px; padding: 1px 6px; cursor: pointer; }
button[aria-selected=true] { background: #23395d; color: #fff; border-color: #23395d; }
.spacer { flex: 1; }
main { overflow: auto; padding: 6px; flex: 1; min-height: 0; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 2px 6px; border-bottom: 1px solid #eee; vertical-align: top; white-space: nowrap; }
td.wrap { white-space: pre-wrap; word-break: break-word; }
th { background: #fafafa; position: sticky; top: 0; }
.state-ready { color: #0a7d32; } .state-crashed { color: #b00020; } .state-hibernated { color: #6b6b72; } .state-booting, .state-loading { color: #9a6700; }
.err { color: #b00020; } .muted { color: #6b6b72; }
pre { margin: 0; white-space: pre-wrap; font: 11px ui-monospace, monospace; }
.toolbar { display: flex; gap: 6px; align-items: center; margin-bottom: 6px; }
input { font: inherit; padding: 1px 4px; }
h4 { margin: 8px 0 4px; }
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: (Node | string | null | undefined)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  for (const c of children) if (c !== null && c !== undefined) e.append(c);
  return e;
}

function table(headers: string[], rows: (Node | string)[][], empty = "Nothing here."): HTMLElement {
  if (rows.length === 0) return el("p", { class: "muted" }, empty);
  return el(
    "table",
    {},
    el("thead", {}, el("tr", {}, ...headers.map((h) => el("th", {}, h)))),
    el("tbody", {}, ...rows.map((r) => el("tr", {}, ...r.map((c) => (c instanceof Node && c.nodeName === "TD" ? c : el("td", {}, c)))))),
  );
}

const ms = (n: number | undefined) => (n === undefined ? "" : n < 10 ? n.toFixed(1) + " ms" : Math.round(n) + " ms");
const bytes = (n: number) => (n < 1024 ? n + " B" : n < 1024 * 1024 ? (n / 1024).toFixed(1) + " KB" : (n / 1024 / 1024).toFixed(1) + " MB");
const time = (at: number) => new Date(at).toISOString().slice(11, 23);
const json = (v: unknown) => (v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v));

function parseHotkey(spec: string): (e: KeyboardEvent) => boolean {
  const parts = spec.toLowerCase().split("+");
  const key = parts.pop() ?? "";
  const want = new Set(parts);
  return (e) =>
    e.key.toLowerCase() === key &&
    e.ctrlKey === want.has("ctrl") &&
    e.shiftKey === want.has("shift") &&
    e.altKey === want.has("alt") &&
    e.metaKey === want.has("meta");
}

export function mountDevtools(host: GraftHost, opts: DevtoolsOptions = {}): Devtools {
  const floating = !opts.container;
  const root = el("div", { "data-graft-devtools": "" });
  (opts.container ?? document.body).append(root);
  const shadow = root.attachShadow({ mode: "open" });
  shadow.append(el("style", {}, STYLE));
  const panel = el("div", { class: "panel " + (floating ? "floating" : "inline"), role: "dialog", "aria-label": "Graft devtools" });
  const header = el("header", {}, el("b", {}, "Graft"));
  const body = el("main");
  panel.append(header, body);
  shadow.append(panel);

  let tab: TabName = "instances";
  let isOpen = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  const tabButtons = new Map<TabName, HTMLButtonElement>();
  for (const [name, label] of TABS) {
    const b = el("button", { "data-tab": name, "aria-selected": "false" }, label);
    b.onclick = () => show(name);
    tabButtons.set(name, b);
    header.append(b);
  }
  header.append(el("span", { class: "spacer" }));
  const closeButton = el("button", { "aria-label": "Close" }, "×");
  closeButton.onclick = () => close();
  if (floating) header.append(closeButton);

  // —— errors, from every instance ——
  const errors: AppError[] = [];
  const watched = new Map<AppInstance, () => void>();
  const watch = (inst: AppInstance) => {
    if (watched.has(inst)) return;
    watched.set(
      inst,
      inst.on("error", (e) => {
        errors.push({ at: Date.now(), appId: inst.appId, instanceId: inst.id, kind: e.kind, message: e.message, ...(e.stack ? { stack: e.stack } : {}) });
        if (errors.length > 500) errors.shift();
        if (isOpen && tab === "errors") render();
      }),
    );
  };
  for (const inst of host.instances.values()) watch(inst);
  const offLifecycle = host.onLifecycle("instance", (e) => {
    if (e.state === "terminated") {
      watched.get(e.instance)?.();
      watched.delete(e.instance);
    } else watch(e.instance);
  });

  // —— messages, while the log records ——
  const messages: TraceEntry[] = [];
  let recording = true;
  let filter = "";
  const max = opts.maxMessages ?? 500;
  const offTrace = host.trace((e) => {
    if (!recording) return;
    messages.push(e);
    if (messages.length > max) messages.splice(0, messages.length - max);
  });

  // —— tabs ——
  async function renderInstances(): Promise<Node> {
    const d = host.diagnostics();
    const rows = d.instances.map((i) => {
      const inst = host.instances.get(i.id);
      const actions = el("td");
      const act = (label: string, fn: () => unknown) => {
        const b = el("button", {}, label);
        b.onclick = () => void Promise.resolve(fn()).then(render);
        actions.append(b, " ");
      };
      if (inst) {
        if (inst.live) act("Hibernate", () => inst.hibernate());
        else act("Resume", () => inst.resume());
        act("Reload", () => inst.reload());
        act("Terminate", () => inst.terminate("devtools"));
      }
      const t = i.timings;
      return [
        i.appId,
        el("span", { class: "muted" }, i.id),
        i.version,
        el("span", { class: "state-" + i.state }, i.state + (i.keepAlive ? " · keepAlive" : "")),
        [t.loaderConnected, t.appConnected, t.appReady].map(ms).filter(Boolean).join(" / "),
        String(i.pendingCalls ?? 0),
        actions,
      ];
    });
    return el(
      "div",
      {},
      el("p", { class: "muted" }, d.instances.length + " instances · live limit " + d.policy.maxLiveInstances + " · " + d.router.messagesPerSecond + " msg/s"),
      table(["App", "Instance", "Version", "State", "Loader / connected / ready", "Pending", ""], rows, "No instances."),
    );
  }

  async function renderCalls(): Promise<Node> {
    const s = host.diagnostics().router as unknown as {
      pendingCalls: number;
      oldestPendingMs: number;
      channelList?: { instanceId: string; appId: string; docSeq: number; role: string; aux: boolean; inflight: number; outgoing: number; methods: number; subscriptions: number; unresponsive: boolean }[];
      perInstance?: Record<string, { pendingCalls: number; oldestPendingMs: number }>;
    };
    const rows = (s.channelList ?? []).map((c) => [
      c.appId,
      el("span", { class: "muted" }, c.instanceId),
      c.role + (c.aux ? " (port)" : "") + " #" + c.docSeq,
      String(c.inflight),
      String(c.outgoing),
      ms(s.perInstance?.[c.instanceId]?.oldestPendingMs && s.perInstance[c.instanceId]!.pendingCalls ? s.perInstance[c.instanceId]!.oldestPendingMs : undefined),
      String(c.methods),
      String(c.subscriptions),
      c.unresponsive ? el("span", { class: "err" }, "unresponsive") : "",
    ]);
    return el(
      "div",
      {},
      el("p", { class: "muted" }, s.pendingCalls + " requests in flight" + (s.pendingCalls ? " · oldest " + ms(s.oldestPendingMs) : "")),
      table(["App", "Instance", "Channel", "In", "Out", "Oldest", "Methods", "Subs", ""], rows, "No channels."),
    );
  }

  async function renderSubscriptions(): Promise<Node> {
    const x = host.inspect();
    if (!x) return el("p", { class: "muted" }, "This router does not describe its tables.");
    const out = el("div");
    out.append(
      el("h4", {}, "Host"),
      table(["Method", "Allow"], x.host.methods.map((m) => [m.name, json(m.allow)]), "No host methods."),
      table(["Subscribed to", "From", "Priority"], x.host.subscriptions.map((s) => [s.pattern, json(s.from), json(s.priority)]), "The host subscribes to nothing."),
    );
    for (const i of x.instances) {
      out.append(
        el("h4", {}, i.appId + " ", el("span", { class: "muted" }, i.instanceId + " #" + i.docSeq)),
        table(["Method", "Allow"], i.methods.map((m) => [m.name, json(m.allow)]), "No methods."),
        table(["Subscribed to", "From", "Priority"], i.subscriptions.map((s) => [s.pattern + (s.filter ? " (filtered)" : ""), json(s.from), json(s.priority)]), "No subscriptions."),
        el("p", { class: "muted" }, "Interest (events worth sending from here): " + (i.interest.join(", ") || "none")),
      );
    }
    return out;
  }

  async function renderMessages(): Promise<Node> {
    if (!offTrace) return el("p", { class: "muted" }, "This router does not report its messages.");
    const pause = el("button", {}, recording ? "Pause" : "Record");
    pause.onclick = () => {
      recording = !recording;
      render();
    };
    const clear = el("button", {}, "Clear");
    clear.onclick = () => {
      messages.length = 0;
      render();
    };
    const input = el("input", { placeholder: "filter", value: filter });
    input.oninput = () => {
      filter = input.value;
      render();
    };
    const f = filter.toLowerCase();
    const shown = messages.filter((m) => !f || [m.instanceId, m.t, m.name ?? "", m.code ?? ""].some((s) => s.toLowerCase().includes(f))).slice(-200).reverse();
    return el(
      "div",
      {},
      el("div", { class: "toolbar" }, pause, clear, input, el("span", { class: "muted" }, messages.length + " kept")),
      table(
        ["Time", "", "Instance", "Type", "Name", "Id", ""],
        shown.map((m) => [time(m.at), m.dir === "in" ? "←" : "→", m.instanceId, m.t, m.name ?? "", m.id === undefined ? "" : String(m.id), m.code ? el("span", { class: "err" }, m.code) : ""]),
        "No messages yet.",
      ),
    );
  }

  let bindingFilter = "";
  async function renderBindings(): Promise<Node> {
    const list = (host.diagnostics() as { bindings?: BindingInfo[] }).bindings;
    if (!list) return el("p", { class: "muted" }, "This host does not report route bindings.");
    const out = el(
      "div",
      {},
      table(
        ["Binding", "App", "Instance", "Host URL", "App route", "Entries", "Shim"],
        list.map((b) => [
          b.key,
          b.appId,
          el("span", { class: "muted" }, b.instanceId),
          el("td", { class: "wrap" }, b.hostUrl),
          el("td", { class: "wrap" }, b.route),
          b.entries === undefined ? "" : String(b.entries),
          b.shim === "active" || b.shim === undefined ? (b.shim ?? "") : el("span", { class: "err" }, b.shim),
        ]),
        "No bindings.",
      ),
    );
    if (list.length === 0) return out;
    const input = el("input", { placeholder: "filter", value: bindingFilter });
    input.oninput = () => {
      bindingFilter = input.value;
      render();
    };
    const f = bindingFilter.toLowerCase();
    const rows = list
      .flatMap((b) => (b.messages ?? []).map((m) => ({ b, m })))
      .filter(({ b, m }) => !f || [b.key, m.t, m.route ?? "", m.dropped ?? "", m.note ?? ""].some((x) => x.toLowerCase().includes(f)))
      .sort((x, y) => y.m.at - x.m.at)
      .slice(0, 200);
    out.append(
      el("h4", {}, "History messages"),
      el("div", { class: "toolbar" }, input),
      el(
        "div",
        { "data-refresh": "" },
        table(
          ["Time", "", "Binding", "Type", "Route", "Seq / ack", "Dropped"],
          rows.map(({ b, m }) => [
            time(m.at),
            m.dir === "in" ? "←" : "→",
            b.key,
            m.t + (m.delta === undefined ? "" : " " + m.delta),
            el("td", { class: "wrap" }, m.route ?? ""),
            [m.seq, m.ack].map((n) => (n === undefined ? "–" : String(n))).join(" / "),
            m.dropped ? el("span", { class: "err" }, m.dropped + (m.note ? " · " + m.note : "")) : el("span", { class: "muted" }, m.note ?? ""),
          ]),
          "No history messages yet.",
        ),
      ),
    );
    return out;
  }

  async function renderStorage(): Promise<Node> {
    type Lease = { id: string; from: string; to: string; domain: string; path: string; access: string; expiresAt: number | null };
    type Session = { instanceId: string; appId: string; grants: Record<string, string>; leases: string[] };
    const s = host.storage as typeof host.storage & { leases?: () => Promise<Lease[]>; sessions?: () => Promise<Session[]> };
    const [domains, estimate, leases, sessions] = await Promise.all([
      s.domains(),
      s.estimate().catch(() => undefined),
      s.leases ? s.leases().catch(() => []) : Promise.resolve(undefined),
      s.sessions ? s.sessions().catch(() => []) : Promise.resolve(undefined),
    ]);
    const info = s.info();
    const out = el(
      "div",
      {},
      el("p", { class: "muted" }, "Backend " + info.kind + (estimate ? " · origin " + bytes(estimate.usage) + " of " + bytes(estimate.quota) + (estimate.persisted ? " · persisted" : " · not persisted") : "")),
      table(
        ["Domain", "Used", "Quota", "Owner", "Readers", "Writers"],
        domains.map((d) => [d.id, bytes(d.usage), d.quota === null ? "" : bytes(d.quota), d.acl?.owner ?? "", (d.acl?.readers ?? []).join(", "), (d.acl?.writers ?? []).join(", ")]),
        "No domains.",
      ),
    );
    if (sessions) {
      out.append(
        el("h4", {}, "Sessions"),
        table(
          ["App", "Instance", "Grants", "Leases"],
          sessions.map((x) => [x.appId, el("span", { class: "muted" }, x.instanceId), Object.entries(x.grants).map(([d, a]) => d + " " + a).join(", "), x.leases.join(", ")]),
          "No app has opened its storage.",
        ),
      );
    }
    if (leases) {
      out.append(
        el("h4", {}, "Leases"),
        table(["Id", "From", "To", "Domain", "Path", "Access", "Expires"], leases.map((l) => [l.id, l.from, l.to, l.domain, l.path, l.access, l.expiresAt ? time(l.expiresAt) : ""]), "No leases."),
      );
    }
    return out;
  }

  async function renderErrors(): Promise<Node> {
    const clear = el("button", {}, "Clear");
    clear.onclick = () => {
      errors.length = 0;
      render();
    };
    return el(
      "div",
      {},
      el("div", { class: "toolbar" }, clear, el("span", { class: "muted" }, errors.length + " errors")),
      table(
        ["Time", "App", "Kind", "Message"],
        [...errors].reverse().map((e) => [time(e.at), e.appId, e.kind, el("td", { class: "wrap" }, el("span", { class: "err" }, e.message), e.stack ? el("pre", { class: "muted" }, e.stack) : null)]),
        "No errors.",
      ),
    );
  }

  async function renderCapabilities(): Promise<Node> {
    return el("pre", {}, host.describeForAI());
  }

  const renderers: Record<TabName, () => Promise<Node>> = {
    instances: renderInstances,
    calls: renderCalls,
    subscriptions: renderSubscriptions,
    messages: renderMessages,
    bindings: renderBindings,
    storage: renderStorage,
    errors: renderErrors,
    capabilities: renderCapabilities,
  };

  let rendering = Promise.resolve();
  function render(): Promise<void> {
    rendering = rendering.then(async () => {
      if (disposed || !isOpen) return;
      const scroll = body.scrollTop;
      let node: Node;
      try {
        node = await renderers[tab]();
      } catch (e) {
        node = el("p", { class: "err" }, String(e));
      }
      // Keep the filter box usable while typing: do not rebuild the tab under the caret.
      const active = shadow.activeElement;
      if (active instanceof HTMLInputElement && (tab === "messages" || tab === "bindings")) {
        const pick = (n: ParentNode) => n.querySelector("[data-refresh]") ?? n.querySelector("table, p.muted");
        const table = pick(body);
        const fresh = (node as HTMLElement).querySelector ? pick(node as HTMLElement) : null;
        if (table && fresh) table.replaceWith(fresh);
      } else {
        body.replaceChildren(node);
      }
      body.scrollTop = scroll;
    });
    return rendering;
  }

  function show(name: TabName): void {
    tab = name;
    for (const [n, b] of tabButtons) b.setAttribute("aria-selected", String(n === name));
    if (isOpen) void render();
  }

  function open(): void {
    if (disposed || isOpen) return;
    isOpen = true;
    panel.hidden = false;
    void render();
    timer = setInterval(() => void render(), opts.refreshMs ?? 1000);
  }

  function close(): void {
    if (!isOpen) return;
    isOpen = false;
    panel.hidden = true;
    clearInterval(timer);
  }

  const matches = opts.hotkey === false ? undefined : parseHotkey(opts.hotkey ?? "Ctrl+Shift+G");
  const onKey = (e: KeyboardEvent) => {
    if (matches?.(e)) {
      e.preventDefault();
      isOpen ? close() : open();
    }
  };
  if (matches) document.addEventListener("keydown", onKey);

  panel.hidden = true;
  show(tab);
  if (opts.open ?? !floating) open();

  return {
    open,
    close,
    toggle: () => (isOpen ? close() : open()),
    get isOpen() {
      return isOpen;
    },
    show,
    dispose() {
      if (disposed) return;
      close();
      disposed = true;
      document.removeEventListener("keydown", onKey);
      offTrace?.();
      offLifecycle();
      for (const off of watched.values()) off();
      watched.clear();
      root.remove();
    },
  };
}
