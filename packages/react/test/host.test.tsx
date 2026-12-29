// @vitest-environment happy-dom
import { StrictMode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import type { GraftHost } from "@graftweb/host";
import { GraftApp, GraftHostProvider, useHostMethod, useInstance } from "../src/host.js";
import { FakeHost, type FakeInstance } from "../../host/test/fake-host.js";

const tick = () => act(() => new Promise((r) => setTimeout(r, 5)));
afterEach(() => cleanup());

function withHost(host: FakeHost, node: React.ReactNode, strict = false) {
  const tree = <GraftHostProvider host={host as unknown as GraftHost}>{node}</GraftHostProvider>;
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}
const only = (h: FakeHost) => [...h.instances.values()][0] as FakeInstance;

describe("<GraftApp>", () => {
  test("mounts into its container and shows the fallback until ready", async () => {
    const host = new FakeHost();
    withHost(host, <GraftApp appId="com.acme.report" params={{ id: "1" }} route="/r" fallback={<p>loading</p>} style={{ height: 300 }} />);
    expect(host.mounts).toHaveLength(1);
    expect(host.mounts[0]).toMatchObject({ appId: "com.acme.report", opts: { params: { id: "1" }, route: "/r" } });
    expect((host.mounts[0]!.container as HTMLElement).closest("[data-graft-app]")?.getAttribute("data-graft-app")).toBe("com.acme.report");
    expect(screen.getByText("loading")).toBeTruthy();
    await act(async () => only(host).setState("ready"));
    expect(screen.queryByText("loading")).toBeNull();
  });

  test("the root keeps the className and style it is given: no position of its own", async () => {
    const host = new FakeHost();
    withHost(host, <GraftApp appId="a" className="absolute inset-0" style={{ top: 4 }} fallback={<p>loading</p>} />);
    const root = (host.mounts[0]!.container as HTMLElement).closest("[data-graft-app]") as HTMLElement;
    expect(root.className).toBe("absolute inset-0");
    expect(root.style.position).toBe("");
    expect(root.style.top).toBe("4px");
    // The fallback is placed against a positioned box inside the root, over the frame's container.
    const overlay = screen.getByText("loading").parentElement!;
    expect(overlay.style.position).toBe("absolute");
    expect((overlay.parentElement as HTMLElement).style.position).toBe("relative");
    expect(overlay.parentElement).toBe((host.mounts[0]!.container as HTMLElement).parentElement);
  });

  test("StrictMode's double mount keeps one instance; unmount ends it after a tick", async () => {
    const host = new FakeHost();
    const r = withHost(host, <GraftApp appId="a" />, true);
    await tick();
    expect(host.mounts).toHaveLength(1);
    expect(only(host).calls).not.toContain("terminate");
    r.unmount();
    await tick();
    expect(only(host).calls).toContain("terminate");
  });

  test("autoHeight goes to mount", () => {
    const host = new FakeHost();
    withHost(host, <GraftApp appId="a" autoHeight={{ min: 80, max: 600 }} />);
    expect(host.mounts[0]!.opts).toMatchObject({ autoHeight: { min: 80, max: 600 } });
  });

  test("keepAlive hibernates on unmount and resumes the same instance on mount", async () => {
    const host = new FakeHost();
    const r = withHost(host, <GraftApp appId="a" keepAlive />);
    expect(host.mounts[0]!.opts).toMatchObject({ instanceId: "a", keepAlive: true });
    r.unmount();
    await tick();
    expect(only(host).calls).toEqual(["hibernate"]);
    withHost(host, <GraftApp appId="a" keepAlive />);
    expect(host.instances.size).toBe(1);
    expect(only(host).calls).toContain("resume");
  });

  test("params and route changes go to the instance; the app's route changes come back", async () => {
    const host = new FakeHost();
    const routes: string[] = [];
    const view = (p: { id: string; route: string }) => <GraftApp appId="a" params={{ id: p.id }} route={p.route} onRouteChange={(x) => routes.push(x)} />;
    const r = withHost(host, view({ id: "1", route: "/a" }));
    await tick();
    r.rerender(<GraftHostProvider host={host as unknown as GraftHost}>{view({ id: "2", route: "/b" })}</GraftHostProvider>);
    await tick();
    expect(only(host).calls).toEqual(['setParams:{"id":"2"}', "navigate:/b"]);
    act(() => only(host).fire("navigate", "/c"));
    expect(routes).toEqual(["/c"]);
  });

  test("frame gives the iframe's class and style; a change goes to the instance", async () => {
    const host = new FakeHost();
    const view = (dark: boolean) => (
      <GraftApp appId="a" title="Report" frame={{ className: dark ? "rounded dark" : "rounded", style: { colorScheme: dark ? "dark" : "light", "--ring": "red" } }} />
    );
    const r = withHost(host, view(false));
    expect(host.mounts[0]!.opts.frame).toEqual({ title: "Report", className: "rounded", style: { "color-scheme": "light", "--ring": "red" } });
    await tick();
    expect(only(host).calls).toEqual([]);
    r.rerender(<GraftHostProvider host={host as unknown as GraftHost}>{view(true)}</GraftHostProvider>);
    await tick();
    expect(only(host).calls).toEqual(['frame:{"title":"Report","className":"rounded dark","style":{"color-scheme":"dark","--ring":"red"}}']);
    r.rerender(<GraftHostProvider host={host as unknown as GraftHost}>{view(true)}</GraftHostProvider>);
    await tick();
    expect(only(host).calls).toHaveLength(1);
  });

  test("a crash shows errorFallback; retry resumes; autoRestart retries first", async () => {
    const host = new FakeHost();
    withHost(host, <GraftApp appId="a" autoRestart={1} errorFallback={(e, retry) => <button onClick={retry}>{String((e as Error).message)}</button>} />);
    await act(async () => only(host).setState("crashed", new Error("boom")));
    await tick();
    expect(only(host).calls).toEqual(["resume"]);
    expect(screen.queryByText("boom")).toBeNull();
    await act(async () => only(host).setState("crashed", new Error("boom again")));
    await tick();
    const button = screen.getByText("boom again");
    await act(async () => button.click());
    expect(only(host).calls).toEqual(["resume", "resume"]);
    expect(screen.queryByText("boom again")).toBeNull();
  });
});

describe("hooks", () => {
  test("useHostMethod exposes while mounted and calls the latest function", async () => {
    const host = new FakeHost();
    function Methods({ n }: { n: number }) {
      useHostMethod("erp.n", () => n);
      return null;
    }
    const r = withHost(host, <Methods n={1} />);
    expect(host.methods.get("erp.n")!()).toBe(1);
    r.rerender(<GraftHostProvider host={host as unknown as GraftHost}><Methods n={2} /></GraftHostProvider>);
    expect(host.methods.get("erp.n")!()).toBe(2);
    r.unmount();
    expect(host.methods.has("erp.n")).toBe(false);
  });

  test("useInstance follows an app's instance and its state", async () => {
    const host = new FakeHost();
    function Status() {
      const { state } = useInstance("a");
      return <p>state: {state ?? "none"}</p>;
    }
    withHost(host, <><Status /><GraftApp appId="a" /></>);
    await tick();
    expect(screen.getByText("state: loading")).toBeTruthy();
    await act(async () => only(host).setState("ready"));
    expect(screen.getByText("state: ready")).toBeTruthy();
  });

  test("GraftHostProvider without options or host reports it", () => {
    render(<GraftHostProvider errorFallback={(e) => <p>{(e as Error).message}</p>} />);
    expect(screen.getByText(/needs options or host/)).toBeTruthy();
  });
});

describe("<GraftApp bind>", () => {
  const adapter = { current: () => ({ pathname: "/", search: "", hash: "" }), navigate() {}, listen: () => () => {} };

  test("mounts bound; a change of options binds again; unmounting releases the binding", async () => {
    const host = new FakeHost();
    const r = withHost(host, <GraftApp appId="a" bind={{ path: "/products", adapter }} />);
    expect(host.mounts[0]!.opts).toMatchObject({ bind: { path: "/products", adapter } });
    expect(host.binds).toHaveLength(1);
    // Same options in a new object: nothing to do.
    r.rerender(<GraftHostProvider host={host as unknown as GraftHost}><GraftApp appId="a" bind={{ path: "/products", adapter }} /></GraftHostProvider>);
    await tick();
    expect(host.binds).toHaveLength(1);
    r.rerender(<GraftHostProvider host={host as unknown as GraftHost}><GraftApp appId="a" bind={{ param: "panel", adapter }} /></GraftHostProvider>);
    await tick();
    expect(host.binds.map((b) => b.opts.param ?? b.opts.path)).toEqual(["/products", "panel"]);
    expect(only(host).calls).toContain("release:path:/products");
    r.rerender(<GraftHostProvider host={host as unknown as GraftHost}><GraftApp appId="a" /></GraftHostProvider>);
    await tick();
    expect(only(host).binding).toBeNull();
    r.rerender(<GraftHostProvider host={host as unknown as GraftHost}><GraftApp appId="a" bind={{ param: "panel", adapter }} /></GraftHostProvider>);
    await tick();
    r.unmount();
    await tick();
    expect(only(host).calls.slice(-2)).toEqual(["release:param:panel", "terminate"]);
  });

  test("StrictMode's double mount binds once", async () => {
    const host = new FakeHost();
    withHost(host, <GraftApp appId="a" keepAlive bind={{ path: "/p", adapter }} />, true);
    await tick();
    expect(host.binds).toHaveLength(1);
    expect(only(host).calls).not.toContain("release:path:/p");
  });

  test("bind with route, or with history, is an error; history alone goes to mount", () => {
    const host = new FakeHost();
    const quiet = console.error;
    console.error = () => {};
    try {
      expect(() => withHost(host, <GraftApp appId="a" route="/x" bind={{ path: "/p" }} />)).toThrow(/bind or route/);
      expect(() => withHost(host, <GraftApp appId="a" history="isolated" bind={{ path: "/p" }} />)).toThrow(/exclude/);
    } finally {
      console.error = quiet;
    }
    cleanup();
    withHost(host, <GraftApp appId="b" history="isolated" />);
    expect(host.mounts.at(-1)!.opts).toMatchObject({ history: "isolated" });
  });
});

