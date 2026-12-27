import { GraftError, type Unsubscribe } from "../deps.js";
import type { BindEnv } from "./env.js";
import { StateStore } from "./state.js";
import { mappingsConflict, type UrlMapping } from "./url.js";

/** What the table knows of a binding. */
export interface TableEntry {
  readonly key: string;
  readonly mapping: UrlMapping;
  readonly holder: { appId: string; instanceId: string };
}

const CREATED = "graft:bind:#created";
const CREATED_MAX = 1000;

/**
 * The bindings of one host page (docs/design/07 §4, spec A2): one path binding per path (nested paths conflict),
 * one param binding per parameter; path and param bindings live side by side. It also keeps what they share: the
 * entries they made in this session (go clamps to them), the index of the current host entry, the user input on
 * the host page since the last entry, and the state side table.
 */
export class BindingTable {
  readonly env: BindEnv;
  readonly store: StateStore;
  #entries = new Map<string, TableEntry>();
  #created: Set<number>;
  #index: number | null = null;
  #input = false;
  #offInput: Unsubscribe | undefined;

  constructor(env: BindEnv) {
    this.env = env;
    this.store = new StateStore(env.session);
    this.#created = new Set(this.#loadCreated());
  }

  get entries(): readonly TableEntry[] {
    return [...this.#entries.values()];
  }

  /** Throws E_EXISTS when the mapping conflicts with a binding on the page. */
  add(entry: TableEntry): void {
    for (const other of this.#entries.values()) {
      if (other.key === entry.key || mappingsConflict(other.mapping, entry.mapping)) {
        throw new GraftError("E_EXISTS", "a binding on this page already claims " + other.key, {
          detail: { key: other.key, holder: other.holder },
          hint: "Release it first (instance.binding.release()), or bind to another path or parameter.",
        });
      }
    }
    this.#entries.set(entry.key, entry);
    this.#offInput ??= this.env.onUserInput(() => {
      this.#input = true;
    });
  }

  remove(key: string): void {
    this.#entries.delete(key);
    if (this.#entries.size === 0) {
      this.#offInput?.();
      this.#offInput = undefined;
    }
  }

  /** The parameters of the page's param bindings: a path binding treats them as the host's (spec A2). */
  paramNames(): string[] {
    const out: string[] = [];
    for (const e of this.#entries.values()) if (e.mapping.mode === "param") out.push(e.mapping.param);
    return out;
  }

  // —— the current host entry ——

  /** Index of the current host entry: known from a slot, else the last entry of the session history. */
  get index(): number {
    return this.#index ?? Math.max(0, this.env.historyLength() - 1);
  }
  /** A slot or an adapter told the index of the current entry. */
  setIndex(i: number | null): void {
    this.#index = i;
  }

  /** The current entry changed: user input on the host page counts from now. */
  entryChanged(): void {
    this.#input = false;
  }
  get hostInput(): boolean {
    return this.#input;
  }

  /** A binding made the entry after the current one: entries beyond it are gone. */
  pushed(): number {
    const i = this.index + 1;
    for (const c of this.#created) if (c >= i) this.#created.delete(c);
    this.#created.add(i);
    this.#index = i;
    this.#input = false;
    this.#saveCreated();
    return i;
  }

  /** Something other than a binding made the entry after the current one. */
  foreignPush(): number {
    const i = this.index + 1;
    for (const c of this.#created) if (c >= i) this.#created.delete(c);
    this.#index = i;
    this.#input = false;
    this.#saveCreated();
    return i;
  }

  /**
   * delta clamped to the entries bindings made in this session: back steps leave such entries, forward steps
   * reach them (spec A2: all the page's bindings, not only the caller's).
   */
  clampGo(delta: number): number {
    const cur = this.index;
    let steps = 0;
    if (delta < 0) {
      while (steps < -delta && this.#created.has(cur - steps)) steps++;
      return -steps;
    }
    while (steps < delta && this.#created.has(cur + steps + 1)) steps++;
    return steps;
  }

  #loadCreated(): number[] {
    try {
      const v: unknown = JSON.parse(this.env.session?.getItem(CREATED) ?? "[]");
      return Array.isArray(v) ? v.filter((x): x is number => Number.isSafeInteger(x)) : [];
    } catch {
      return [];
    }
  }

  #saveCreated(): void {
    let list = [...this.#created].sort((a, b) => a - b);
    if (list.length > CREATED_MAX) {
      list = list.slice(-CREATED_MAX);
      this.#created = new Set(list);
    }
    try {
      this.env.session?.setItem(CREATED, JSON.stringify(list));
    } catch {
      // best effort: go clamps to this document's entries then
    }
  }
}
