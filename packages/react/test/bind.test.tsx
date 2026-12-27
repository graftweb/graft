// @vitest-environment happy-dom
import { useState } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import type { HostHistoryAdapter, HostNavigationKind } from "@graftweb/host/bind";
import { useHostHistoryAdapter, type RouterLocationLike } from "../src/bind.js";

afterEach(() => cleanup());

const g = (route: string) => ({ v: 2 as const, b: { "path:/p": { app: "a", id: route, route, i: 0 } } });

/** A tiny router with react-router's hook values. */
function setup(basename?: string) {
  const out: { adapter?: HostHistoryAdapter; calls: unknown[]; go?: (l: RouterLocationLike, t: "POP" | "PUSH" | "REPLACE") => void } = { calls: [] };
  function Page() {
    const [nav, setNav] = useState<{ location: RouterLocationLike; type: "POP" | "PUSH" | "REPLACE" }>({ location: { pathname: "/p", search: "", hash: "", state: null }, type: "POP" });
    out.go = (location, type) => setNav({ location, type });
    const navigate = (to: unknown, o?: { replace?: boolean; state?: unknown }) => {
      out.calls.push([to, o]);
      if (typeof to === "string") {
        const u = new URL(to, "https://h.invalid");
        setNav({ location: { pathname: u.pathname, search: u.search, hash: u.hash, state: o?.state ?? null }, type: o?.replace ? "REPLACE" : "PUSH" });
      }
    };
    out.adapter = useHostHistoryAdapter({ location: nav.location, navigationType: nav.type, navigate, ...(basename ? { basename } : {}) });
    return null;
  }
  render(<Page />);
  return out;
}

describe("useHostHistoryAdapter (React)", () => {
  test("keeps one adapter; reports router changes after the first render with their kind", () => {
    const s = setup();
    const a = s.adapter!;
    const seen: Array<[string, HostNavigationKind, unknown]> = [];
    a.listen((l, k) => seen.push([l.pathname + l.search, k, l.state]));
    expect(seen).toEqual([]);
    act(() => s.go!({ pathname: "/p/1", search: "?q", hash: "", state: { graft: g("/1") } }, "POP"));
    act(() => s.go!({ pathname: "/x", search: "", hash: "", state: null }, "PUSH"));
    act(() => s.go!({ pathname: "/y", search: "", hash: "", state: null }, "REPLACE"));
    expect(s.adapter).toBe(a);
    expect(seen).toEqual([
      ["/p/1?q", "traverse", g("/1")],
      ["/x", "push", undefined],
      ["/y", "replace", undefined],
    ]);
  });

  test("navigate goes through the router, merging the current state on replace", () => {
    const s = setup();
    const a = s.adapter!;
    act(() => s.go!({ pathname: "/p", search: "", hash: "", state: { mine: 1 } }, "POP"));
    act(() => void a.navigate("/p/2", { replace: true, state: g("/2") }));
    act(() => void a.navigate("/p/3", { replace: false, state: g("/3") }));
    expect(s.calls).toEqual([
      ["/p/2", { replace: true, state: { mine: 1, graft: g("/2") } }],
      ["/p/3", { replace: false, state: { graft: g("/3") } }],
    ]);
    expect(a.current()).toEqual({ pathname: "/p/3", search: "", hash: "", state: g("/3") });
    a.go!(-2);
    expect(s.calls.at(-1)).toEqual([-2, undefined]);
  });

  test("basename: host URLs carry it, router paths do not", () => {
    const s = setup("/app");
    const a = s.adapter!;
    expect(a.current().pathname).toBe("/app/p");
    act(() => void a.navigate("/app/p/7?x=1", { replace: false, state: g("/7") }));
    expect(s.calls[0]).toEqual(["/p/7?x=1", { replace: false, state: { graft: g("/7") } }]);
  });
});
