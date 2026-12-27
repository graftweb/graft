// @vitest-environment happy-dom
import { afterEach, describe, expect, test } from "vitest";
import type { HostNavigationKind } from "@graftweb/host/bind";
import { useHostHistoryAdapter } from "../src/bind.js";

const g = (route: string) => ({ v: 2 as const, b: { "path:/p": { app: "a", id: route, route, i: 0 } } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** SvelteKit's goto / afterNavigate / page, as far as the adapter uses them. */
function fakeKit() {
  let after: ((nav: { type: string }) => void) | undefined;
  const page = { state: {} as unknown };
  const calls: unknown[] = [];
  return {
    calls,
    page,
    goto: async (url: string, o: { replace?: boolean; state?: unknown }) => {
      calls.push([url, o]);
      page.state = o.state ?? {};
      if (o.replace) history.replaceState({}, "", url);
      else history.pushState({}, "", url);
      after?.({ type: "goto" });
    },
    afterNavigate: (fn: (nav: { type: string }) => void) => (after = fn),
    navigated: (type: string) => after?.({ type }),
  };
}

afterEach(() => history.replaceState(null, "", "/"));

describe("useHostHistoryAdapter (SvelteKit)", () => {
  test("navigate makes shallow entries that keep the state; afterNavigate gives the kind", async () => {
    const kit = fakeKit();
    const a = useHostHistoryAdapter(kit);
    const seen: Array<[string, HostNavigationKind]> = [];
    a.listen((l, k) => seen.push([l.pathname, k]));
    await a.navigate("/p/1", { replace: false, state: g("/1") });
    await a.navigate("/p/2", { replace: true, state: g("/2") });
    expect(kit.calls).toEqual([
      ["/p/1", { shallow: true, replace: false, state: { graft: g("/1") }, persistState: true }],
      ["/p/2", { shallow: true, replace: true, state: { graft: g("/2") }, persistState: true }],
    ]);
    expect(a.current().state).toEqual(g("/2"));
    kit.navigated("enter");
    history.pushState({}, "", "/other");
    kit.navigated("link");
    kit.navigated("popstate");
    expect(seen).toEqual([
      ["/p/1", "push"],
      ["/p/2", "replace"],
      ["/other", "push"],
      ["/other", "traverse"],
    ]);
    a.dispose!();
  });

  test("a popstate SvelteKit does not report becomes a traversal", async () => {
    const kit = fakeKit();
    const a = useHostHistoryAdapter({ ...kit, popFallbackMs: 5 });
    const seen: Array<[string, HostNavigationKind]> = [];
    a.listen((l, k) => seen.push([l.pathname, k]));
    history.replaceState({}, "", "/p/back");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await wait(20);
    expect(seen).toEqual([["/p/back", "traverse"]]);
    a.dispose!();
    history.replaceState({}, "", "/p/again");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await wait(20);
    expect(seen).toHaveLength(1);
  });
});
