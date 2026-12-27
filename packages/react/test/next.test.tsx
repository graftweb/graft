// @vitest-environment happy-dom
import { useState } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import type { HostHistoryAdapter, HostNavigationKind } from "@graftweb/host/bind";
import { useNextHistoryAdapter } from "../src/next.js";

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

const g = (route: string) => ({ v: 2 as const, b: { "path:/p": { app: "a", id: route, route, i: 0 } } });

function setup() {
  const out: { adapter?: HostHistoryAdapter; sync?: () => void } = {};
  function Layout() {
    // usePathname / useSearchParams as the App Router gives them: from the URL, after a render.
    const [loc, setLoc] = useState(() => ({ pathname: location.pathname, search: location.search }));
    out.sync = () => setLoc({ pathname: location.pathname, search: location.search });
    // A new URLSearchParams-like object on each render of the router, as Next.js gives.
    out.adapter = useNextHistoryAdapter({ pathname: loc.pathname, searchParams: loc });
    return null;
  }
  render(<Layout />);
  return out;
}

describe("useNextHistoryAdapter", () => {
  test("native entries; the router's own changes are pushes; its echo of ours is not reported twice", () => {
    const s = setup();
    const a = s.adapter!;
    const seen: Array<[string, HostNavigationKind]> = [];
    a.listen((l, k) => seen.push([l.pathname + l.search, k]));
    act(() => void a.navigate("/p/1", { replace: false, state: g("/1") }));
    act(() => s.sync!());
    expect(history.state).toEqual({ graft: g("/1") });
    history.replaceState({ __NA: true, tree: [] }, "", "/p/1");
    act(() => void a.navigate("/p/1?x", { replace: true, state: g("/1x") }));
    expect(history.state).toEqual({ __NA: true, tree: [], graft: g("/1x") });
    act(() => s.sync!());
    history.pushState({ __NA: true }, "", "/other");
    act(() => s.sync!());
    expect(seen).toEqual([
      ["/p/1", "push"],
      ["/p/1?x", "replace"],
      ["/other", "push"],
    ]);
  });

  test("a traversal comes from popstate with its slot; a slot Next.js dropped is written back", () => {
    const s = setup();
    const a = s.adapter!;
    const seen: Array<[string, HostNavigationKind, unknown]> = [];
    a.listen((l, k) => seen.push([l.pathname, k, l.state]));
    history.replaceState({ graft: g("/2") }, "", "/p/2");
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate", { state: { graft: g("/2") } }));
    });
    expect(seen).toEqual([["/p/2", "traverse", g("/2")]]);
    // Next.js fetched the page again and replaced the state without graft.
    history.replaceState({ __NA: true }, "", "/p/2");
    expect(a.current().state).toEqual(g("/2"));
    // The router renders again: the layout notices and writes the slot back.
    act(() => s.sync!());
    expect(history.state).toEqual({ __NA: true, graft: g("/2") });
    expect(seen).toHaveLength(1);
  });
});
