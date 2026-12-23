import type { DomainId, NodeKind } from "@graftweb/protocol";
import type { BaseChange, DomainAcl } from "./backend.js";

/** Row of the domains store (docs/design/03 §3.4.4). */
export interface DomainRow {
  id: DomainId;
  /** Number of the domain in node keys. */
  no: number;
  nextN: number;
  usage: number;
  quota: number | null;
  acl: DomainAcl | null;
  created: number;
}

export type ContentRef = { inline: string } | { object: string } | null;

/** Row of the nodes store, keyed [d, n]. The root of a domain is n = 1, parent 0, name "". */
export interface NodeRow {
  d: number;
  n: number;
  parent: number;
  name: string;
  kind: NodeKind;
  size: number;
  mtime: number;
  ctime: number;
  gen: number;
  type?: string;
  meta?: Record<string, string>;
  content: ContentRef;
}

export interface ObjectRow {
  id: string;
  state: "writing" | "live" | "doomed";
  /** When it got its state (ms). */
  since: number;
}

export interface JournalRow {
  seq: number;
  at: number;
  domain: DomainId;
  changes: BaseChange[];
}

export const ROOT_N = 1;

/** One metadata transaction. Reads in a write transaction see its own writes. */
export interface MetaTxn {
  getDomain(id: DomainId): Promise<DomainRow | undefined>;
  putDomain(row: DomainRow): void;
  deleteDomain(id: DomainId): void;
  listDomains(): Promise<DomainRow[]>;
  /** Allocates a domain number (a counter in the database). */
  nextDomainNo(): Promise<number>;

  getNode(d: number, n: number): Promise<NodeRow | undefined>;
  getChild(d: number, parent: number, name: string): Promise<NodeRow | undefined>;
  /** Children in name order, after `after` (exclusive). */
  listChildren(d: number, parent: number, after?: string, limit?: number): Promise<NodeRow[]>;
  putNode(row: NodeRow): void;
  deleteNode(d: number, n: number): void;

  getInline(id: string): Promise<Uint8Array | undefined>;
  putInline(id: string, data: Uint8Array): void;
  deleteInline(id: string): void;

  getObject(id: string): Promise<ObjectRow | undefined>;
  putObject(row: ObjectRow): void;
  deleteObject(id: string): void;
  objectsIn(state: ObjectRow["state"]): Promise<ObjectRow[]>;

  /** Appends a journal row and returns its sequence number. */
  appendJournal(domain: DomainId, changes: BaseChange[]): Promise<number>;
  journalSince(seq: number): Promise<JournalRow[]>;
  trimJournal(keepFrom: number): void;
}

export interface MetaDb {
  read<T>(fn: (tx: MetaTxn) => Promise<T>): Promise<T>;
  /** Runs fn in one transaction: all its writes are committed, or none if it throws. */
  write<T>(fn: (tx: MetaTxn) => Promise<T>): Promise<T>;
  close?(): void;
}

const nodeKey = (d: number, n: number) => `${d}:${n}`;
const childKey = (d: number, parent: number, name: string) => `${d}:${parent}/${name}`;

const DELETED = Symbol("deleted");
type Slot<T> = T | typeof DELETED;

function clone<T>(v: T): T {
  return structuredClone(v);
}

/** An in-memory MetaDb: the memory backend, and the reference for the IndexedDB one. */
export class MemoryMetaDb implements MetaDb {
  readonly domains = new Map<string, DomainRow>();
  readonly nodes = new Map<string, NodeRow>();
  readonly children = new Map<string, number>();
  readonly inline = new Map<string, Uint8Array>();
  readonly objects = new Map<string, ObjectRow>();
  readonly journal: JournalRow[] = [];
  counters = { domainNo: 0, seq: 0 };
  #queue: Promise<unknown> = Promise.resolve();

  read<T>(fn: (tx: MetaTxn) => Promise<T>): Promise<T> {
    return fn(new MemoryTxn(this, false));
  }

  write<T>(fn: (tx: MetaTxn) => Promise<T>): Promise<T> {
    const run = this.#queue.then(async () => {
      const tx = new MemoryTxn(this, true);
      const result = await fn(tx);
      tx.commit();
      return result;
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }
}

class MemoryTxn implements MetaTxn {
  readonly #db: MemoryMetaDb;
  readonly #writable: boolean;
  readonly #domains = new Map<string, Slot<DomainRow>>();
  readonly #nodes = new Map<string, Slot<NodeRow>>();
  readonly #inline = new Map<string, Slot<Uint8Array>>();
  readonly #objects = new Map<string, Slot<ObjectRow>>();
  readonly #journal: JournalRow[] = [];
  #counters: { domainNo: number; seq: number };
  #trimFrom = -1;

  constructor(db: MemoryMetaDb, writable: boolean) {
    this.#db = db;
    this.#writable = writable;
    this.#counters = { ...db.counters };
  }

  #w(): void {
    if (!this.#writable) throw new Error("write in a read transaction");
  }

  #get<T>(overlay: Map<string, Slot<T>>, base: Map<string, T>, key: string): T | undefined {
    const o = overlay.get(key);
    if (o === DELETED) return undefined;
    if (o !== undefined) return clone(o);
    const b = base.get(key);
    return b === undefined ? undefined : clone(b);
  }

  async getDomain(id: DomainId) {
    return this.#get(this.#domains, this.#db.domains, id);
  }
  putDomain(row: DomainRow) {
    this.#w();
    this.#domains.set(row.id, clone(row));
  }
  deleteDomain(id: DomainId) {
    this.#w();
    this.#domains.set(id, DELETED);
  }
  async listDomains() {
    const ids = new Set([...this.#db.domains.keys(), ...this.#domains.keys()]);
    const out: DomainRow[] = [];
    for (const id of ids) {
      const row = this.#get(this.#domains, this.#db.domains, id);
      if (row) out.push(row);
    }
    return out.sort((a, b) => (a.id < b.id ? -1 : 1));
  }
  async nextDomainNo() {
    this.#w();
    return ++this.#counters.domainNo;
  }

  async getNode(d: number, n: number) {
    return this.#get(this.#nodes, this.#db.nodes, nodeKey(d, n));
  }
  async getChild(d: number, parent: number, name: string) {
    for (const [k, v] of this.#nodes) {
      if (v !== DELETED && v.d === d && v.parent === parent && v.name === name) return clone(v);
      void k;
    }
    const n = this.#db.children.get(childKey(d, parent, name));
    if (n === undefined) return undefined;
    const row = this.#get(this.#nodes, this.#db.nodes, nodeKey(d, n));
    return row && row.parent === parent && row.name === name ? row : undefined;
  }
  async listChildren(d: number, parent: number, after?: string, limit = Infinity) {
    const seen = new Map<string, NodeRow>();
    for (const row of this.#db.nodes.values()) {
      if (row.d !== d || row.parent !== parent) continue;
      const cur = this.#get(this.#nodes, this.#db.nodes, nodeKey(d, row.n));
      if (cur && cur.parent === parent) seen.set(cur.name, cur);
    }
    for (const v of this.#nodes.values()) {
      if (v !== DELETED && v.d === d && v.parent === parent) seen.set(v.name, clone(v));
    }
    const rows = [...seen.values()]
      .filter((r) => after === undefined || r.name > after)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return rows.slice(0, limit);
  }
  putNode(row: NodeRow) {
    this.#w();
    this.#nodes.set(nodeKey(row.d, row.n), clone(row));
  }
  deleteNode(d: number, n: number) {
    this.#w();
    this.#nodes.set(nodeKey(d, n), DELETED);
  }

  async getInline(id: string) {
    return this.#get(this.#inline, this.#db.inline, id);
  }
  putInline(id: string, data: Uint8Array) {
    this.#w();
    this.#inline.set(id, data.slice());
  }
  deleteInline(id: string) {
    this.#w();
    this.#inline.set(id, DELETED);
  }

  async getObject(id: string) {
    return this.#get(this.#objects, this.#db.objects, id);
  }
  putObject(row: ObjectRow) {
    this.#w();
    this.#objects.set(row.id, clone(row));
  }
  deleteObject(id: string) {
    this.#w();
    this.#objects.set(id, DELETED);
  }
  async objectsIn(state: ObjectRow["state"]) {
    const ids = new Set([...this.#db.objects.keys(), ...this.#objects.keys()]);
    const out: ObjectRow[] = [];
    for (const id of ids) {
      const row = this.#get(this.#objects, this.#db.objects, id);
      if (row && row.state === state) out.push(row);
    }
    return out;
  }

  async appendJournal(domain: DomainId, changes: BaseChange[]) {
    this.#w();
    const seq = ++this.#counters.seq;
    this.#journal.push({ seq, at: Date.now(), domain, changes: clone(changes) });
    return seq;
  }
  async journalSince(seq: number) {
    return [...this.#db.journal, ...this.#journal].filter((r) => r.seq > seq).map(clone);
  }
  trimJournal(keepFrom: number) {
    this.#w();
    this.#trimFrom = Math.max(this.#trimFrom, keepFrom);
  }

  commit(): void {
    const db = this.#db;
    for (const [k, v] of this.#domains) v === DELETED ? db.domains.delete(k) : db.domains.set(k, v);
    for (const [k, v] of this.#nodes) {
      const old = db.nodes.get(k);
      if (old) {
        const ck = childKey(old.d, old.parent, old.name);
        if (db.children.get(ck) === old.n) db.children.delete(ck);
      }
      if (v === DELETED) db.nodes.delete(k);
      else {
        db.nodes.set(k, v);
        db.children.set(childKey(v.d, v.parent, v.name), v.n);
      }
    }
    for (const [k, v] of this.#inline) v === DELETED ? db.inline.delete(k) : db.inline.set(k, v);
    for (const [k, v] of this.#objects) v === DELETED ? db.objects.delete(k) : db.objects.set(k, v);
    db.journal.push(...this.#journal);
    if (this.#trimFrom >= 0) {
      const keep = db.journal.filter((r) => r.seq >= this.#trimFrom);
      db.journal.length = 0;
      db.journal.push(...keep);
    }
    db.counters = this.#counters;
  }
}
