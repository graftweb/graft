/**
 * Capability descriptions (docs/design/04 §SDK.5.4, §SDK.7.2): what a caller may call and
 * subscribe to, as graft.describe returns it, and a Markdown rendering for AI prompts.
 */
import type { AccessList } from "./access.js";
import type { EventSchema, MethodSchema } from "./wire.js";

export interface DescribedMethod {
  name: string;
  description?: string;
  schema?: MethodSchema;
  /** A host method that waits for the user: no timeout applies to calls of it. */
  interactive?: boolean;
  /** Only in descriptions made for the host. */
  allow?: AccessList;
}

export interface DescribedEvent {
  name: string;
  await: boolean;
  cancelable: boolean;
  description?: string;
  schema?: EventSchema;
  allow?: AccessList;
}

export interface DescribedApp {
  appId: string;
  version?: string;
  /** Instances running now. */
  instances: number;
  methods: DescribedMethod[];
  events: DescribedEvent[];
}

export interface DescribedContract {
  namespace: string;
  methods: string[];
  events: string[];
  /** TypeScript source the host published with the contract. */
  source?: string;
}

export interface CapabilityDescription {
  /** Who the description is for. */
  for: { kind: "host" } | { kind: "app"; appId: string };
  /** capabilities: what the host offers beyond methods and events (CAPS), such as "navigate-host". */
  host: { name?: string; capabilities?: string[]; methods: DescribedMethod[]; events: DescribedEvent[] };
  apps: DescribedApp[];
  contracts: DescribedContract[];
}

function schemaText(s: unknown): string {
  if (s === undefined) return "";
  const t = s as { type?: unknown; title?: unknown };
  if (typeof t.title === "string") return t.title;
  if (typeof t.type === "string") return t.type;
  if (Array.isArray(t.type)) return t.type.join(" | ");
  return "unknown";
}

function signature(m: DescribedMethod): string {
  const params = m.schema?.params?.map((p, i) => {
    const name = typeof (p as { title?: unknown }).title === "string" ? String((p as { title: string }).title) : `arg${i}`;
    const type = typeof (p as { type?: unknown }).type === "string" ? String((p as { type: string }).type) : "unknown";
    return `${name}: ${type}`;
  });
  const returns = m.schema?.returns !== undefined ? `: ${schemaText(m.schema.returns)}` : "";
  return `${m.name}(${params ? params.join(", ") : "…"})${returns}`;
}

function schemaBlock(label: string, s: unknown): string[] {
  if (s === undefined) return [];
  return [`  ${label}:`, "  ```json", ...JSON.stringify(s, null, 2).split("\n").map((l) => "  " + l), "  ```"];
}

function methodLines(m: DescribedMethod, target: string): string[] {
  const out = [`- \`${signature(m)}\`${m.description ? " — " + m.description : ""}`];
  out.push(`  Call: \`await app.call(${JSON.stringify(target)}, ${JSON.stringify(m.name)}, …)\``);
  if (m.interactive) out.push("  Waits for the user: no timeout applies; cancel the call with a signal to stop waiting.");
  if (m.allow !== undefined) out.push(`  Allowed callers: ${JSON.stringify(m.allow)}`);
  m.schema?.params?.forEach((p, i) => out.push(...schemaBlock(`Parameter ${i + 1}`, p)));
  out.push(...schemaBlock("Returns", m.schema?.returns));
  return out;
}

function eventLines(e: DescribedEvent, source: string): string[] {
  const flags = [e.await ? "awaited" : "", e.cancelable ? "cancelable" : ""].filter(Boolean).join(", ");
  const out = [`- \`${e.name}\`${flags ? ` (${flags})` : ""}${e.description ? " — " + e.description : ""}`];
  out.push(`  Subscribe: \`app.on(${JSON.stringify(e.name)}, (payload, ev) => …, { from: ${JSON.stringify(source)} })\``);
  if (e.allow !== undefined) out.push(`  Allowed subscribers: ${JSON.stringify(e.allow)}`);
  out.push(...schemaBlock("Payload", e.schema?.payload));
  return out;
}

/** Markdown for a prompt: what the described caller can call and subscribe to, and how. */
export function describeToMarkdown(d: CapabilityDescription): string {
  const lines: string[] = [];
  const who = d.for.kind === "host" ? "the host" : `the app \`${d.for.appId}\``;
  lines.push(`# Capabilities${d.host.name ? ` of ${d.host.name}` : ""}`, "", `What ${who} can call and subscribe to through Graft (@graftweb/app). Calls return promises; failures are GraftErrors with a code and often a hint.`, "");
  if (d.host.capabilities?.length) {
    const what: Record<string, string> = { "navigate-host": "navigates its page when an app asks: `app.navigateHost(path | { app, route }, { newTab?, replace? })`" };
    lines.push("## Host capabilities", "", ...d.host.capabilities.map((c) => "- `" + c + "`" + (what[c] ? ": " + what[c] : "")), "");
  }
  lines.push("## Host methods", "");
  if (d.host.methods.length) for (const m of d.host.methods) lines.push(...methodLines(m, "host"));
  else lines.push("None.");
  lines.push("", "## Host events", "");
  if (d.host.events.length) for (const e of d.host.events) lines.push(...eventLines(e, "host"));
  else lines.push("None declared.");
  for (const a of d.apps) {
    lines.push("", `## App \`${a.appId}\`${a.version ? ` ${a.version}` : ""} (${a.instances} running)`, "");
    if (a.methods.length) for (const m of a.methods) lines.push(...methodLines(m, a.appId));
    else lines.push("No methods available to you.");
    if (a.events.length) {
      lines.push("");
      for (const e of a.events) lines.push(...eventLines(e, a.appId));
    }
  }
  if (d.contracts.length) {
    lines.push("", "## Contracts", "", "Typed definitions: `app.remote(target, Contract)` gives typed methods.", "");
    for (const c of d.contracts) {
      lines.push(`### ${c.namespace}`, "", `Methods: ${c.methods.map((m) => "`" + m + "`").join(", ") || "none"}. Events: ${c.events.map((e) => "`" + e + "`").join(", ") || "none"}.`);
      if (c.source) lines.push("", "```ts", c.source.trimEnd(), "```");
      lines.push("");
    }
  }
  return lines.join("\n").trimEnd() + "\n";
}
