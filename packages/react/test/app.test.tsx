// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { GraftApp } from "../../app/src/app.js";
import { createStandaloneEndpoint } from "../../app/src/standalone.js";
import type { GraftApp as GraftAppType } from "@graftweb/app";
import { GraftProvider, useGraft, useGraftEvent, useGraftMethod, useGraftRouteSync, useStorageFile } from "../src/app.js";

afterEach(() => cleanup());
const tick = () => act(() => new Promise((r) => setTimeout(r, 5)));

function standalone() {
  return new GraftApp(createStandaloneEndpoint({ appId: "a" }), { autoRoute: false, diagnostics: false });
}
const asApp = (a: unknown) => a as GraftAppType;

describe("<GraftProvider>", () => {
  test("children register methods before ready() is called", async () => {
    const app = standalone();
    const order: string[] = [];
    const ready = app.ready.bind(app);
    app.ready = () => {
      order.push("ready");
      ready();
    };
    function Child() {
      useGraftMethod("x.add", (a: number, b: number) => {
        order.push("called");
        return a + b;
      });
      order.push("render");
      return <p>child</p>;
    }
    render(
      <GraftProvider app={asApp(app)}>
        <Child />
      </GraftProvider>,
    );
    expect(screen.getByText("child")).toBeTruthy();
    expect(order).toEqual(["render", "ready"]);
    await expect(app.call("a", "x.add", 2, 3)).resolves.toBe(5);
  });

  test("useGraftEvent receives events while mounted", async () => {
    const app = standalone();
    const got: unknown[] = [];
    function Listen() {
      useGraftEvent("x.ping", (p) => void got.push(p));
      return null;
    }
    const r = render(
      <GraftProvider app={asApp(app)}>
        <Listen />
      </GraftProvider>,
    );
    await app.emit("x.ping", 1, { await: true });
    r.unmount();
    await app.emit("x.ping", 2, { await: true });
    expect(got).toEqual([1]);
  });

  test("useGraft outside a provider throws", () => {
    function Bad() {
      useGraft();
      return null;
    }
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<Bad />)).toThrow(/no GraftProvider/);
  });
});

describe("useStorageFile", () => {
  test("reads, saves and follows changes through file.watch", async () => {
    let content: string | undefined = "first";
    let watcher: (() => void) | undefined;
    const file = {
      exists: async () => content !== undefined,
      readText: async () => content!,
      writeText: async (t: string) => {
        content = t;
      },
      watch: (cb: () => void) => {
        watcher = cb;
        return Object.assign(() => (watcher = undefined), { subscribed: Promise.resolve(), onRevoked() {} });
      },
    };
    const app = { storage: { app: async () => ({ file: () => file }), shared: async () => ({ file: () => file }) }, ready() {} };
    let save: ((t: string) => Promise<void>) | undefined;
    function Notes() {
      const [text, s, state] = useStorageFile("app", "notes.txt");
      save = s;
      return <p>{state.loading ? "loading" : text}</p>;
    }
    const r = render(
      <GraftProvider app={asApp(app)}>
        <Notes />
      </GraftProvider>,
    );
    await tick();
    expect(screen.getByText("first")).toBeTruthy();
    await act(async () => save!("second"));
    expect(screen.getByText("second")).toBeTruthy();
    content = "from another tab";
    await act(async () => watcher!());
    await tick();
    expect(screen.getByText("from another tab")).toBeTruthy();
    r.unmount();
    expect(watcher).toBeUndefined();
  });
});

describe("useGraftRouteSync", () => {
  test("reports the router's location and navigates when the host asks", async () => {
    const reported: string[] = [];
    let onNav: ((r: string) => void) | undefined;
    const app = {
      ready() {},
      reportRoute: (r: string) => reported.push(r),
      onNavigate: (fn: (r: string) => void) => {
        onNav = fn;
        return () => (onNav = undefined);
      },
    };
    const navigated: string[] = [];
    function Sync({ at }: { at: string }) {
      useGraftRouteSync(at, (to) => navigated.push(to));
      return null;
    }
    const r = render(
      <GraftProvider app={asApp(app)}>
        <Sync at="/a" />
      </GraftProvider>,
    );
    r.rerender(
      <GraftProvider app={asApp(app)}>
        <Sync at="/b" />
      </GraftProvider>,
    );
    onNav!("/c");
    expect(reported).toEqual(["/a", "/b"]);
    expect(navigated).toEqual(["/c"]);
  });
});
