import type { BindEnv } from "../src/bind/env.js";
import type { GraftEntryState, HostHistoryAdapter, HostLocation, HostNavigationKind } from "../src/bind/types.js";

/** A joint session history with one document: entries, an index, popstate as a later task. */
export class FakeHistory implements HostHistoryAdapter {
  entries: { url: string; state?: GraftEntryState }[];
  index = 0;
  fns = new Set<(l: HostLocation, k: HostNavigationKind) => void>();
  calls: string[] = [];
  disposed = 0;
  stateful = true;
  constructor(url: string) {
    this.entries = [{ url }];
  }
  loc(): HostLocation {
    const e = this.entries[this.index]!;
    const u = new URL(e.url, "https://host.test");
    return { pathname: u.pathname, search: u.search, hash: u.hash, ...(e.state ? { state: structuredClone(e.state) } : {}) };
  }
  current() {
    return this.loc();
  }
  navigate(url: string, o: { replace: boolean; state?: GraftEntryState }) {
    this.calls.push((o.replace ? "replace " : "push ") + url);
    const entry = { url, ...(o.state ? { state: structuredClone(o.state) } : {}) };
    if (o.replace) this.entries[this.index] = entry;
    else {
      this.entries.splice(this.index + 1, Infinity, entry);
      this.index++;
    }
    this.fire(o.replace ? "replace" : "push");
  }
  /** The host's own code navigates (observeHostCalls). */
  hostNavigate(url: string, replace = false) {
    if (replace) this.entries[this.index] = { url, ...(this.entries[this.index]!.state ? { state: this.entries[this.index]!.state } : {}) };
    else {
      this.entries.splice(this.index + 1, Infinity, { url });
      this.index++;
    }
    this.fire(replace ? "replace" : "push");
  }
  listen(fn: (l: HostLocation, k: HostNavigationKind) => void) {
    this.fns.add(fn);
    return () => this.fns.delete(fn);
  }
  go(d: number) {
    this.calls.push("go " + d);
    const to = this.index + d;
    if (to < 0 || to >= this.entries.length) return;
    queueMicrotask(() => {
      this.index = to;
      this.fire("traverse");
    });
  }
  /** The user presses back or forward. */
  traverse(d: number) {
    this.index += d;
    this.fire("traverse");
  }
  dispose() {
    this.disposed++;
  }
  fire(k: HostNavigationKind) {
    const l = this.loc();
    for (const fn of [...this.fns]) fn(l, k);
  }
  get url() {
    return this.entries[this.index]!.url;
  }
}

export class FakeEnv implements BindEnv {
  origin = "https://host.test";
  t = 0;
  store = new Map<string, string>();
  inputs = new Set<() => void>();
  title = "";
  constructor(private h: () => FakeHistory) {}
  now() {
    return this.t;
  }
  historyLength() {
    return this.h().entries.length;
  }
  go(d: number) {
    this.h().go(d);
  }
  session = {
    getItem: (k: string) => this.store.get(k) ?? null,
    setItem: (k: string, v: string) => void this.store.set(k, v),
    removeItem: (k: string) => void this.store.delete(k),
  };
  onUserInput(fn: () => void) {
    this.inputs.add(fn);
    return () => this.inputs.delete(fn);
  }
  input() {
    for (const fn of this.inputs) fn();
  }
  setTitle(t: string) {
    this.title = t;
  }
}

