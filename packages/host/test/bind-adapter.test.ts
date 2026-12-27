// @vitest-environment happy-dom
import { afterEach, describe, expect, test } from "vitest";
import { historyAdapter, navigationAdapter } from "../src/bind/adapters/index.js";
import { graftStateOf, withGraftState } from "../src/bind/adapters/state.js";
import type { HostHistoryAdapter, HostLocation, HostNavigationKind } from "../src/bind/types.js";

const g = (route: string) => ({ v: 2 as const, b: { "path:/p": { app: "com.acme.p", id: route, route, i: 0 } } });
const adapters: HostHistoryAdapter[] = [];
const make = (o?: Parameters<typeof historyAdapter>[0]) => {
  const a = historyAdapter(o);
  adapters.push(a);
  return a;
};
const record = (a: HostHistoryAdapter) => {
  const seen: Array<[string, HostNavigationKind, HostLocation["state"]]> = [];
  a.listen((l, k) => seen.push([l.pathname + l.search + l.hash, k, l.state]));
  return seen;
};
const popped = () => new Promise<void>((r) => window.addEventListener("popstate", () => setTimeout(r, 0), { once: true }));

afterEach(() => {
  adapters.splice(0).forEach((a) => a.dispose?.());
  history.replaceState(null, "", "/");
});

describe("entry state helpers", () => {
  test("graftStateOf takes only a v2 object", () => {
    expect(graftStateOf({ graft: g("/a") })).toEqual(g("/a"));
    expect(graftStateOf({ graft: { v: 1, app: "x" } })).toBeUndefined();
    expect(graftStateOf(null)).toBeUndefined();
    expect(graftStateOf("graft")).toBeUndefined();
  });
  test("withGraftState keeps the other keys", () => {
    expect(withGraftState({ key: "k", idx: 3 }, g("/a"))).toEqual({ key: "k", idx: 3, graft: g("/a") });
    expect(withGraftState({ key: "k", graft: g("/a") }, undefined)).toEqual({ key: "k" });
    expect(withGraftState(7, g("/a"))).toEqual({ graft: g("/a") });
  });
});

describe("historyAdapter", () => {
  test("navigate pushes and replaces, keeping the router's keys on replace", () => {
    const a = make();
    const seen = record(a);
    a.navigate("/p/1?x=1#h", { replace: false, state: g("/1") });
    expect(location.pathname + location.search + location.hash).toBe("/p/1?x=1#h");
    expect(history.state).toEqual({ graft: g("/1") });
    history.replaceState({ ...history.state, key: "abc" }, "", location.href);
    seen.length = 0;
    a.navigate("/p/2", { replace: true, state: g("/2") });
    expect(history.state).toEqual({ key: "abc", graft: g("/2") });
    expect(seen).toEqual([["/p/2", "replace", g("/2")]]);
    expect(a.current()).toEqual({ pathname: "/p/2", search: "", hash: "", state: g("/2") });
  });

  test("reports the host's own pushState / replaceState calls once, not its own navigations twice", () => {
    const a = make();
    const seen = record(a);
    a.navigate("/p/1", { replace: false, state: g("/1") });
    history.pushState({ router: 1 }, "", "/other");
    history.replaceState({ router: 2 }, "", "/other?y");
    expect(seen).toEqual([
      ["/p/1", "push", g("/1")],
      ["/other", "push", undefined],
      ["/other?y", "replace", undefined],
    ]);
  });

  test("observeHostCalls: false does not wrap and does not report host calls", () => {
    const push = history.pushState;
    const a = make({ observeHostCalls: false });
    expect(history.pushState).toBe(push);
    const seen = record(a);
    history.pushState(null, "", "/x");
    expect(seen).toEqual([]);
  });

  test("a traversal is reported with the entry's state", async () => {
    const a = make();
    a.navigate("/p/1", { replace: false, state: g("/1") });
    a.navigate("/p/2", { replace: false, state: g("/2") });
    const seen = record(a);
    const p = popped();
    a.go!(-1);
    await p;
    expect(seen).toEqual([["/p/1", "traverse", g("/1")]]);
  });

  test("adapters of one page share one wrapping; the last dispose restores history", () => {
    const push = history.pushState;
    const replace = history.replaceState;
    const a = make();
    const wrapped = history.pushState;
    const b = make();
    expect(history.pushState).toBe(wrapped);
    const sa = record(a);
    const sb = record(b);
    b.navigate("/p/9", { replace: false, state: g("/9") });
    expect(sa).toEqual([["/p/9", "push", g("/9")]]);
    expect(sb).toEqual(sa);
    a.dispose!();
    expect(history.pushState).toBe(wrapped);
    b.dispose!();
    expect(history.pushState).toBe(push);
    expect(history.replaceState).toBe(replace);
    adapters.length = 0;
  });

  test("a wrapping installed on top of ours is left in place", () => {
    const push = history.pushState;
    const a = make();
    const calls: string[] = [];
    const ours = history.pushState;
    history.pushState = function (this: History, ...args: Parameters<History["pushState"]>) {
      calls.push(String(args[2]));
      return ours.apply(this, args);
    };
    const theirs = history.pushState;
    a.dispose!();
    adapters.length = 0;
    expect(history.pushState).toBe(theirs);
    history.pushState(null, "", "/z");
    expect(calls).toEqual(["/z"]);
    expect(location.pathname).toBe("/z");
    history.pushState = push;
  });
});

describe("navigationAdapter", () => {
  test("throws without the Navigation API", () => {
    const w = { location } as unknown as Window;
    expect(() => navigationAdapter({ window: w })).toThrow(/Navigation API/);
  });

  test("navigates through navigation.navigate, intercepting its own navigations, and maps entry changes", async () => {
    // A minimal Navigation API: navigate fires the navigate event synchronously, then currententrychange.
    let state: unknown = { router: 1 };
    let intercepted = 0;
    const nav = new EventTarget() as EventTarget & Record<string, unknown>;
    nav.currentEntry = { getState: () => state };
    nav.navigate = (url: string, o: { state?: unknown; history?: string }) => {
      const ev = Object.assign(new Event("navigate"), {
        navigationType: o.history,
        destination: { url: new URL(url, location.href).href },
        canIntercept: true,
        hashChange: false,
        downloadRequest: null,
        formData: null,
        intercept: () => intercepted++,
      });
      nav.dispatchEvent(ev);
      state = o.state;
      nav.dispatchEvent(Object.assign(new Event("currententrychange"), { navigationType: o.history }));
      return { committed: Promise.resolve(), finished: Promise.resolve() };
    };
    const w = { navigation: nav, location, history } as unknown as Window;
    const a = navigationAdapter({ window: w });
    const seen = record(a);
    await a.navigate("/p/1", { replace: true, state: g("/1") });
    expect(state).toEqual({ router: 1, graft: g("/1") });
    await a.navigate("/p/2", { replace: false, state: g("/2") });
    expect(state).toEqual({ graft: g("/2") });
    expect(intercepted).toBe(2);
    nav.dispatchEvent(Object.assign(new Event("currententrychange"), { navigationType: "traverse" }));
    expect(seen.map((s) => s[1])).toEqual(["replace", "push", "traverse"]);
    expect(seen[2]![2]).toEqual(g("/2"));
    // Not its own, not asked to: left alone.
    nav.dispatchEvent(Object.assign(new Event("navigate"), { navigationType: "push", destination: { url: location.origin + "/x" }, canIntercept: true, downloadRequest: null, formData: null, intercept: () => intercepted++ }));
    expect(intercepted).toBe(2);
    a.dispose!();
    nav.dispatchEvent(Object.assign(new Event("currententrychange"), { navigationType: "push" }));
    expect(seen).toHaveLength(3);
  });
});
