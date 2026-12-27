import { cloneSizeOver } from "../rpc/size.js";
import type { SessionLike } from "./env.js";
import type { GraftSlot } from "./types.js";

/** Where an app's history state goes (docs/design/07 §9.4). */
export const STATE_LIMITS = {
  /** Up to this, in the host entry. */
  inlineBytes: 64 * 1024,
  /** Up to this, in the host page's sessionStorage; larger state is dropped. */
  sideBytes: 1024 * 1024,
  /** Side table entries per binding, and bytes for all bindings, least recently used out first. */
  sideEntries: 200,
  sideTotalBytes: 4 * 1024 * 1024,
} as const;

const PREFIX = "graft:bind:";
const INDEX = PREFIX + "#index";

interface IndexRow {
  k: string;
  /** Binding key. */
  b: string;
  n: number;
}

export type StorePlacement = { state?: unknown; ref?: string; dropped?: "too-large" | "not-json" | "no-room" };

/** The app states of a page's bindings: inline in the entry, or in a sessionStorage side table. */
export class StateStore {
  #session: SessionLike | null;

  constructor(session: SessionLike | null) {
    this.#session = session;
  }

  /** Where to keep state for a slot of binding key with id. */
  place(key: string, id: string, state: unknown): StorePlacement {
    if (state === undefined || state === null) return {};
    const over = cloneSizeOver([state], [], STATE_LIMITS.inlineBytes);
    if (over === undefined) return { state };
    if (over > STATE_LIMITS.sideBytes || cloneSizeOver([state], [], STATE_LIMITS.sideBytes) !== undefined) return { dropped: "too-large" };
    const s = this.#session;
    if (!s) return { dropped: "no-room" };
    let json: string;
    try {
      json = JSON.stringify(state);
    } catch {
      return { dropped: "not-json" };
    }
    if (json === undefined) return { dropped: "not-json" };
    const ref = PREFIX + key + ":" + id;
    const rows = this.#index().filter((r) => r.k !== ref);
    rows.push({ k: ref, b: key, n: json.length * 2 });
    this.#evict(rows, key);
    try {
      s.setItem(ref, json);
    } catch {
      // full: drop the oldest half and try once more
      this.#evict(rows, key, Math.floor(rows.length / 2));
      try {
        s.setItem(ref, json);
      } catch {
        this.#writeIndex(rows.filter((r) => r.k !== ref));
        return { dropped: "no-room" };
      }
    }
    this.#writeIndex(rows);
    return { ref };
  }

  /** The app state a slot of binding key names, or null. */
  read(key: string, slot: GraftSlot | undefined): unknown {
    if (!slot) return null;
    if (slot.state !== undefined) return slot.state;
    // Only the binding's own side table entries: an entry's state is the host's to rewrite, the table's index is not state.
    const own = PREFIX + key + ":";
    if (!slot.ref || !slot.ref.startsWith(own) || slot.ref.slice(own.length).startsWith("@") || !this.#session) return null;
    const json = this.#session.getItem(slot.ref);
    if (json === null) return null;
    try {
      const v: unknown = JSON.parse(json);
      this.#touch(slot.ref);
      return v;
    } catch {
      return null;
    }
  }

  /** A JSON record of the binding's own (for adapters that cannot keep state in entries), by name. */
  getRecord(key: string, name: string): unknown {
    const json = this.#session?.getItem(PREFIX + key + ":@" + name);
    if (!json) return undefined;
    try {
      return JSON.parse(json);
    } catch {
      return undefined;
    }
  }
  setRecord(key: string, name: string, value: unknown): void {
    try {
      this.#session?.setItem(PREFIX + key + ":@" + name, JSON.stringify(value));
    } catch {
      // best effort
    }
  }

  #index(): IndexRow[] {
    const json = this.#session?.getItem(INDEX);
    if (!json) return [];
    try {
      const v: unknown = JSON.parse(json);
      return Array.isArray(v) ? v.filter((r): r is IndexRow => !!r && typeof r.k === "string" && typeof r.b === "string" && typeof r.n === "number") : [];
    } catch {
      return [];
    }
  }

  #writeIndex(rows: IndexRow[]): void {
    try {
      this.#session?.setItem(INDEX, JSON.stringify(rows));
    } catch {
      // the entries stay; the next write rebuilds what it can
    }
  }

  #touch(ref: string): void {
    const rows = this.#index();
    const i = rows.findIndex((r) => r.k === ref);
    if (i < 0 || i === rows.length - 1) return;
    rows.push(...rows.splice(i, 1));
    this.#writeIndex(rows);
  }

  /** Drop the least recently used rows: over the binding's entry limit, the total byte limit, and at least `atLeast`. */
  #evict(rows: IndexRow[], key: string, atLeast = 0): void {
    const s = this.#session!;
    const drop = (i: number) => {
      s.removeItem(rows[i]!.k);
      rows.splice(i, 1);
    };
    let dropped = 0;
    while (rows.length > 1 && dropped < atLeast) {
      drop(0);
      dropped++;
    }
    let own = rows.filter((r) => r.b === key).length;
    for (let i = 0; own > STATE_LIMITS.sideEntries && i < rows.length - 1; ) {
      if (rows[i]!.b === key) {
        drop(i);
        own--;
      } else i++;
    }
    let total = rows.reduce((a, r) => a + r.n, 0);
    while (total > STATE_LIMITS.sideTotalBytes && rows.length > 1) {
      total -= rows[0]!.n;
      drop(0);
    }
  }
}
