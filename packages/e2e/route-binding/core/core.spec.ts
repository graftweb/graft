import { expect, test, type Frame, type Page } from "@playwright/test";

// The binding core end to end: the real host (createHost, mount({ bind })) and the real runtime origin with its
// service worker and history shim. See server.mjs and host.ts.

type Mount = Record<string, unknown>;

async function open(page: Page, url: string, mounts: Mount[], policy?: object) {
  await page.goto("/elsewhere");
  await page.evaluate((o) => localStorage.setItem("core-options", JSON.stringify(o)), { mounts, ...(policy ? { policy } : {}) });
  await page.goto(url);
  await page.waitForFunction(() => (globalThis as any).core?.ready === true, null, { timeout: 30_000 });
}

/** The app frame of mount i, once its probe runs. */
async function frame(page: Page, i = 0): Promise<Frame> {
  const f = (await (await page.waitForSelector("#slot-" + i + " iframe")).contentFrame())!;
  await f.waitForFunction(() => !!(globalThis as any).probe);
  return f;
}
/** The frame of mount i as it is now (a multi-page app's frame changes documents). */
async function current(page: Page, i = 0): Promise<Frame> {
  return (await (await page.$("#slot-" + i + " iframe"))!.contentFrame())!;
}

const where = (f: Frame) => f.evaluate(() => (globalThis as any).probe.where());
const hostUrl = (page: Page) => page.evaluate(() => location.pathname + location.search + location.hash);
const hostLength = (page: Page) => page.evaluate(() => history.length);
const diag = (page: Page, i = 0) => page.evaluate((i) => (globalThis as any).core.diagnostics()[i], i);

/** Push in the app with real input: the probe pushes its next route on a click. */
async function clickPush(f: Frame, route: string, state: unknown = null) {
  await f.evaluate(([route, state]) => ((globalThis as any).probe.next = { route, state }), [route, state] as const);
  await f.click("#push");
}

/** The app route a host URL of a path binding at base means. */
const under = (base: string, url: string) => (url === base ? "/" : url.startsWith(base + "/") || url.startsWith(base + "?") ? url.slice(base.length) || "/" : null);

/** Wait until the app and the host agree on where they are. */
async function settled(page: Page, f: Frame, route: string, url: string) {
  await expect.poll(async () => (await where(f)).route).toBe(route);
  await expect.poll(() => hostUrl(page), { message: "host URL; bindings: " + JSON.stringify(await page.evaluate(() => (globalThis as any).core.diagnostics())) }).toBe(url);
}

test("deep link, push, browser back and forward", async ({ page }) => {
  await open(page, "/c/p/x?q=1", [{ app: "probe", bind: { path: "/c/p" } }]);
  const f = await frame(page);
  await settled(page, f, "/x?q=1", "/c/p/x?q=1");
  const len = await hostLength(page);
  await clickPush(f, "/y", { n: 1 });
  await settled(page, f, "/y", "/c/p/y");
  expect(await hostLength(page)).toBe(len + 1);
  await page.goBack();
  await settled(page, f, "/x?q=1", "/c/p/x?q=1");
  await page.goForward();
  await settled(page, f, "/y", "/c/p/y");
  expect((await where(f)).state).toEqual({ n: 1 });
});

test("a push in flight while the user goes back: the host's entry wins", async ({ page }) => {
  await open(page, "/c/p/a", [{ app: "probe", bind: { path: "/c/p" } }]);
  const f = await frame(page);
  await clickPush(f, "/b");
  await settled(page, f, "/b", "/c/p/b");
  await f.evaluate(() => ((globalThis as any).probe.next = { route: "/c", state: null }));
  await f.focus("#push");
  const len = await hostLength(page);
  await Promise.all([page.keyboard.press("k"), page.evaluate(() => history.back())]);
  await expect.poll(async () => (await where(f)).route !== "/b" || (await hostLength(page)) !== len).toBe(true);
  // Whatever won, the app ends where the host URL says.
  await expect.poll(async () => under("/c/p", await hostUrl(page)) === (await where(f)).route, { timeout: 5000 }).toBe(true);
  await page.waitForTimeout(300);
  expect(under("/c/p", await hostUrl(page))).toBe((await where(f)).route);
});

test("pushes over the rate limit are replaces", async ({ page }) => {
  await open(page, "/c/p", [{ app: "probe", bind: { path: "/c/p" } }]);
  const f = await frame(page);
  const len = await hostLength(page);
  await f.evaluate(() => {
    let n = 0;
    (globalThis as any).probe.next = { route: () => "/r" + ++n, state: null };
  });
  await f.focus("#push");
  // 34 pushes at once: a burst of 30 makes entries, the rest replace. (Not many more: WebKit refuses a document more
  // than about 100 history calls in 10 seconds, and the shim makes its own.)
  await page.keyboard.type("k".repeat(34));
  await settled(page, f, "/r34", "/c/p/r34");
  const added = (await hostLength(page)) - len;
  expect(added).toBeGreaterThanOrEqual(30);
  expect(added).toBeLessThan(34);
  expect((await diag(page)).counts["rate-limited"]).toBeGreaterThan(0);
});

test("replaces are merged", async ({ page }) => {
  await open(page, "/c/p", [{ app: "probe", bind: { path: "/c/p" } }]);
  const f = await frame(page);
  const before = await hostLength(page);
  await f.evaluate(() => {
    for (let i = 0; i < 20; i++) (globalThis as any).probe.replace("/m?i=" + i);
  });
  await settled(page, f, "/m?i=19", "/c/p/m?i=19");
  expect(await hostLength(page)).toBe(before);
  const replaces = (await diag(page)).messages.filter((m: any) => m.dir === "in" && m.t === "replace").length;
  expect(replaces).toBeLessThan(5);
});

test("a push without user input is a replace", async ({ page }) => {
  await open(page, "/c/p", [{ app: "probe", bind: { path: "/c/p" } }]);
  const f = await frame(page);
  const len = await hostLength(page);
  await f.evaluate(() => (globalThis as any).probe.push("/u"));
  await settled(page, f, "/u", "/c/p/u");
  expect(await hostLength(page)).toBe(len);
  expect((await diag(page)).counts["unattended-push"]).toBe(1);
});

test("the app's go is clamped to the entries bindings made", async ({ page }) => {
  await open(page, "/c/p", [{ app: "probe", bind: { path: "/c/p" } }]);
  const f = await frame(page);
  await clickPush(f, "/a");
  await clickPush(f, "/b");
  await settled(page, f, "/b", "/c/p/b");
  await f.evaluate(() => history.go(-5));
  await settled(page, f, "/", "/c/p");
  await page.waitForTimeout(300);
  expect(await hostUrl(page)).toBe("/c/p");
  expect((await diag(page)).counts["go-clamped"]).toBe(1);
});

test("go across bindings: the host's history is one line", async ({ page }) => {
  await open(page, "/c/p", [
    { app: "probe", bind: { path: "/c/p" } },
    { app: "probe", id: "com.e2e.core.side", bind: { param: "s" } },
  ]);
  const main = await frame(page, 0);
  const side = await frame(page, 1);
  await clickPush(side, "/room");
  await settled(page, side, "/room", "/c/p?s=%2Froom");
  await clickPush(main, "/a");
  await settled(page, main, "/a", "/c/p/a?s=%2Froom");
  await main.evaluate(() => history.go(-2));
  await settled(page, main, "/", "/c/p");
  await expect.poll(async () => (await where(side)).route).toBe("/");
});

test("an entry whose slot does not match its URL: the URL wins, the state is gone", async ({ page }) => {
  await open(page, "/c/p", [{ app: "probe", bind: { path: "/c/p" } }]);
  const f = await frame(page);
  await clickPush(f, "/a", { n: 1 });
  await settled(page, f, "/a", "/c/p/a");
  // Host code rewrites the entry's state behind the binding's back.
  await page.evaluate(() => {
    const g = structuredClone(history.state.graft);
    g.b["path:/c/p"].route = "/zzz";
    history.replaceState({ ...history.state, graft: g }, "", location.href);
  });
  await clickPush(f, "/b");
  await settled(page, f, "/b", "/c/p/b");
  await page.goBack();
  await settled(page, f, "/a", "/c/p/a");
  expect((await where(f)).state).toBeNull();
  expect((await diag(page)).counts["slot-mismatch"]).toBe(1);
});

test("a large state goes to the side table and survives a reload", async ({ page }) => {
  await open(page, "/c/p", [{ app: "probe", bind: { path: "/c/p" } }]);
  let f = await frame(page);
  const big = { big: "x".repeat(40_000) };
  await clickPush(f, "/a", big);
  await settled(page, f, "/a", "/c/p/a");
  const slot = (await page.evaluate(() => (globalThis as any).core.entry())).b["path:/c/p"];
  expect(slot.state).toBeUndefined();
  expect(slot.ref).toMatch(/^graft:bind:/);
  await page.reload();
  await page.waitForFunction(() => (globalThis as any).core?.ready === true);
  f = await frame(page);
  await expect.poll(async () => (await where(f)).state).toEqual(big);
  await clickPush(f, "/b");
  await settled(page, f, "/b", "/c/p/b");
  await page.goBack();
  await settled(page, f, "/a", "/c/p/a");
  expect((await where(f)).state).toEqual(big);
});

test("a runtime without the history shim: the binding mirrors the route the SDK reports", async ({ page }) => {
  await open(page, "/c/p/x", [{ app: "probe", id: "com.e2e.core.probe.old", sdk: true, bind: { path: "/c/p" } }], { readyTimeoutMs: 4000 });
  const f = await frame(page);
  await expect.poll(async () => (await diag(page))?.shim, { timeout: 10_000 }).toBe("mirror");
  await clickPush(f, "/y");
  await settled(page, f, "/y", "/c/p/y");
  expect((await diag(page)).counts["history-shim-missing"]).toBe(1);
});

test('a runtime without the history shim and fallback "refuse": the binding ends, the host URL stays', async ({ page }) => {
  await open(page, "/c/p/x", [{ app: "probe", id: "com.e2e.core.probe.old", sdk: true, bind: { path: "/c/p", fallback: "refuse" } }], { readyTimeoutMs: 4000 });
  const f = await frame(page);
  await expect.poll(() => page.evaluate(() => (globalThis as any).core.diagnostics().length), { timeout: 10_000 }).toBe(0);
  await clickPush(f, "/y");
  await expect.poll(async () => (await where(f)).route).toBe("/y");
  await page.waitForTimeout(300);
  expect(await hostUrl(page)).toBe("/c/p/x");
  expect(await page.evaluate(() => (globalThis as any).core.insts[0].state)).toBe("ready");
});

test("an unbound frame: the shim stays out of the way", async ({ page }) => {
  await open(page, "/c/p", [{ app: "probe", sdk: true, route: "/x" }]);
  const f = await frame(page);
  expect(await f.evaluate(() => typeof (globalThis as any).__graftHistory)).toBe("undefined");
  const len = await hostLength(page);
  await clickPush(f, "/y");
  await expect.poll(async () => (await where(f)).route).toBe("/y");
  expect(await hostUrl(page)).toBe("/c/p");
  // The frame's own entry, in the joint session history.
  expect(await hostLength(page)).toBe(len + 1);
});

test("hibernate and resume: the new frame starts at the host's entry, with its state", async ({ page }) => {
  await open(page, "/c/p", [{ app: "probe", keepAlive: true, bind: { path: "/c/p" } }]);
  let f = await frame(page);
  await clickPush(f, "/a", { n: 1 });
  await clickPush(f, "/b");
  await settled(page, f, "/b", "/c/p/b");
  await page.evaluate(() => (globalThis as any).core.insts[0].hibernate());
  await expect.poll(() => page.$("#slot-0 iframe")).toBeNull();
  await page.goBack();
  await expect.poll(() => hostUrl(page)).toBe("/c/p/a");
  await page.evaluate(() => (globalThis as any).core.insts[0].resume());
  f = await frame(page);
  await expect.poll(async () => (await where(f)).route).toBe("/a");
  expect((await where(f)).state).toEqual({ n: 1 });
});

test("a version update reloads the app at the same route", async ({ page }) => {
  await open(page, "/c/p", [{ app: "probe", bind: { path: "/c/p" } }]);
  let f = await frame(page);
  await clickPush(f, "/a", { n: 1 });
  await settled(page, f, "/a", "/c/p/a");
  await page.evaluate(async () => {
    const core = (globalThis as any).core;
    await core.install(0, "2.0.0");
    await core.insts[0].reload({ version: "2.0.0" });
  });
  f = await frame(page);
  await expect.poll(() => f.evaluate(() => (globalThis as any).probe.version)).toBe("2.0.0");
  expect((await where(f)).route).toBe("/a");
  expect((await where(f)).state).toEqual({ n: 1 });
  expect(await hostUrl(page)).toBe("/c/p/a");
});

test('history: "isolated": the app keeps its entries, the host URL never changes', async ({ page }) => {
  await open(page, "/c/p", [{ app: "probe", history: "isolated", route: "/s" }]);
  const f = await frame(page);
  const len = await hostLength(page);
  await clickPush(f, "/t");
  await expect.poll(async () => (await where(f)).route).toBe("/t");
  expect(await hostUrl(page)).toBe("/c/p");
  expect(await hostLength(page)).toBe(len);
  await f.evaluate(() => history.back());
  await expect.poll(async () => (await where(f)).route).toBe("/s");
  expect(await hostLength(page)).toBe(len);
  expect(await page.evaluate(() => (globalThis as any).core.insts[0].route)).toBe("/s");
});

test("a path binding and two parameter bindings share the host URL; colliding parameters get the prefix", async ({ page }) => {
  await open(page, "/c/p/a?lang=zh", [
    { app: "probe", bind: { path: "/c/p", hostParams: ["lang"] } },
    { app: "probe", id: "com.e2e.core.side1", bind: { param: "s1" } },
    { app: "probe", id: "com.e2e.core.side2", bind: { param: "s2" } },
  ]);
  const main = await frame(page, 0);
  const s1 = await frame(page, 1);
  const s2 = await frame(page, 2);
  await settled(page, main, "/a", "/c/p/a?lang=zh");
  await clickPush(main, "/b?lang=en&s1=x&q=1");
  await settled(page, main, "/b?lang=en&s1=x&q=1", "/c/p/b?lang=zh&app.lang=en&app.s1=x&q=1");
  await clickPush(s1, "/room/1");
  await settled(page, s1, "/room/1", "/c/p/b?lang=zh&app.lang=en&app.s1=x&q=1&s1=%2Froom%2F1");
  await clickPush(s2, "/x");
  await settled(page, s2, "/x", "/c/p/b?lang=zh&app.lang=en&app.s1=x&q=1&s1=%2Froom%2F1&s2=%2Fx");
  const pops = async () => [(await where(main)).pops, (await where(s1)).pops, (await where(s2)).pops];
  const before = await pops();
  await page.goBack();
  await settled(page, s2, "/", "/c/p/b?lang=zh&app.lang=en&app.s1=x&q=1&s1=%2Froom%2F1");
  // Only the binding whose part of the URL changed is told.
  expect(await pops()).toEqual([before[0], before[1], before[2]! + 1]);
  await page.goBack();
  await settled(page, s1, "/", "/c/p/b?lang=zh&app.lang=en&app.s1=x&q=1");
  expect((await where(main)).pops).toBe(before[0]);
});

test("a multi-page app: links make host entries; quick backs end where the host URL says", async ({ page }) => {
  await open(page, "/c/m/a", [{ app: "mpa", bind: { path: "/c/m" } }]);
  const page_ = async () => (await current(page)).evaluate(() => (globalThis as any).probe?.page ?? null).catch(() => null);
  await expect.poll(page_).toBe("a");
  const len = await hostLength(page);
  for (const to of ["b", "c"]) {
    await (await current(page)).click("#to-" + to);
    await expect.poll(page_).toBe(to);
    await expect.poll(() => hostUrl(page)).toBe("/c/m/" + to);
  }
  expect(await hostLength(page)).toBe(len + 2);
  await page.evaluate(() => {
    history.back();
    setTimeout(() => history.back(), 30);
  });
  await expect.poll(() => hostUrl(page)).toBe("/c/m/a");
  await expect.poll(page_, { timeout: 10_000 }).toBe("a");
  await page.goForward();
  await expect.poll(page_).toBe("b");
  await expect.poll(() => hostUrl(page)).toBe("/c/m/b");
});

for (const hostNavigation of ["pop", "reload"] as const) {
  test(`the host navigating under the binding, hostNavigation "${hostNavigation}"`, async ({ page }) => {
    await open(page, "/c/p/a", [{ app: "probe", bind: { path: "/c/p", hostNavigation } }]);
    let f = await frame(page);
    await f.evaluate(() => ((globalThis as any).probe.mark = "first document"));
    const len = await hostLength(page);
    // The host's own code (the default adapter sees its pushState).
    await page.evaluate(() => history.pushState(null, "", "/c/p/z?k=1"));
    f = await current(page);
    await expect.poll(async () => (await f.evaluate(() => (globalThis as any).probe?.where().route).catch(() => null))).toBe("/z?k=1");
    f = await frame(page);
    expect(await hostLength(page)).toBe(len + 1);
    const mark = await f.evaluate(() => (globalThis as any).probe.mark ?? null);
    expect(mark).toBe(hostNavigation === "pop" ? "first document" : null);
    await page.goBack();
    f = await current(page);
    await expect.poll(async () => (await f.evaluate(() => (globalThis as any).probe?.where().route).catch(() => null))).toBe("/a");
    await page.goForward();
    f = await current(page);
    await expect.poll(async () => (await f.evaluate(() => (globalThis as any).probe?.where().route).catch(() => null))).toBe("/z?k=1");
    expect(await hostUrl(page)).toBe("/c/p/z?k=1");
  });
}
