// @vitest-environment happy-dom
import { afterEach, describe, expect, test } from "vitest";
import type { HostNavigationKind } from "@graftweb/host/bind";
import { useHostHistoryAdapter, type VueRouterLike } from "../src/bind.js";

const g = (route: string) => ({ v: 2 as const, b: { "path:/p": { app: "a", id: route, route, i: 0 } } });
const flush = () => new Promise((r) => setTimeout(r, 0));

/** A tiny router with vue-router's shape: push / replace run the guards' afterEach, history.listen sees pops. */
function fakeRouter(base = "") {
  const after = new Set<(to: unknown, from: unknown, failure?: unknown) => void>();
  const pops = new Set<() => void>();
  let fail = false;
  const nav = (to: { path: string; query?: Record<string, string>; hash?: string; state?: unknown } | string, replace: boolean) => {
    const t = typeof to === "string" ? { path: to } : to;
    const q = new URLSearchParams(t.query ?? {}).toString();
    const url = base + t.path + (q ? "?" + q : "") + (t.hash ?? "");
    if (!fail) {
      if (replace) history.replaceState({ ...(history.state ?? {}), ...((t as { state?: object }).state ?? {}) }, "", url);
      else history.pushState({ ...((t as { state?: object }).state ?? {}) }, "", url);
    }
    after.forEach((f) => f(t, null, fail ? new Error("aborted") : undefined));
    return Promise.resolve();
  };
  const router: VueRouterLike & { pop(url: string, state: unknown): void; fail(v: boolean): void } = {
    push: (to) => nav(to, false),
    replace: (to) => nav(to, true),
    go: (d) => history.go(d),
    resolve(to: string) {
      const u = new URL(to, "https://h.invalid");
      return { path: u.pathname, query: Object.fromEntries(u.searchParams), hash: u.hash };
    },
    afterEach(fn) {
      after.add(fn);
      return () => after.delete(fn);
    },
    isReady: () => Promise.resolve(),
    options: { history: { listen: (fn) => (pops.add(fn), () => pops.delete(fn)), base } },
    pop(url, state) {
      history.replaceState(state, "", url);
      pops.forEach((f) => f());
      after.forEach((f) => f({ path: url }, null));
    },
    fail: (v) => (fail = v),
  };
  return router;
}

afterEach(() => history.replaceState(null, "", "/"));

describe("useHostHistoryAdapter (vue-router)", () => {
  test("tells traversals, pushes and replaces apart, and skips failed navigations", async () => {
    const router = fakeRouter();
    const a = useHostHistoryAdapter(router);
    await flush();
    const seen: Array<[string, HostNavigationKind]> = [];
    a.listen((l, k) => seen.push([l.pathname + l.search, k]));
    await router.push("/x");
    await router.replace("/y");
    router.pop("/p/1", { graft: g("/1") });
    router.fail(true);
    await router.push("/z");
    router.fail(false);
    expect(seen).toEqual([
      ["/x", "push"],
      ["/y", "replace"],
      ["/p/1", "traverse"],
    ]);
    expect(a.current().state).toEqual(g("/1"));
    a.dispose!();
  });

  test("navigate pushes and replaces with the graft state, below the router's base", async () => {
    const router = fakeRouter("/app");
    const a = useHostHistoryAdapter(router);
    await flush();
    const seen: HostNavigationKind[] = [];
    a.listen((_l, k) => seen.push(k));
    await a.navigate("/app/p/2?q=1#h", { replace: false, state: g("/2") });
    expect(location.pathname + location.search + location.hash).toBe("/app/p/2?q=1#h");
    expect(history.state).toEqual({ graft: g("/2") });
    await a.navigate("/app/p/3", { replace: true, state: g("/3") });
    expect(history.state).toEqual({ graft: g("/3") });
    expect(seen).toEqual(["push", "replace"]);
    a.dispose!();
  });

  test("adapters of one router share its wrapping; the last dispose restores push and replace", async () => {
    const router = fakeRouter();
    const push = router.push;
    const a = useHostHistoryAdapter(router);
    const b = useHostHistoryAdapter(router);
    await flush();
    const wrapped = router.push;
    expect(wrapped).not.toBe(push);
    const sa: HostNavigationKind[] = [];
    const sb: HostNavigationKind[] = [];
    a.listen((_l, k) => sa.push(k));
    b.listen((_l, k) => sb.push(k));
    await router.replace("/r");
    a.dispose!();
    await router.push("/s");
    expect(sa).toEqual(["replace"]);
    expect(sb).toEqual(["replace", "push"]);
    expect(router.push).toBe(wrapped);
    b.dispose!();
    expect(router.push).toBe(push);
  });
});
