// Route binding features on the real host and runtime (graft/features.ts, graft/server.mjs), with the probe app
// (graft/probe/: the bare History API): query parameter bindings, a path and parameter bindings on one page, host
// parameters and the app parameter prefix, uniqueness, instance.navigate, hibernate / resume / reload, isolated, the
// manifest's routing.bindable, an app without the SDK, and CSP. A push makes a host entry only after user input in
// the app (an unattended push becomes a replace), so the tests click in the app's frame before each one.
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";

type Rbf = {
  install(name: string, o?: { as?: string; manifest?: Record<string, unknown>; files?: Record<string, string>; sdk?: boolean }): Promise<string>;
  mount(appId: string, o?: Record<string, unknown>): Promise<{ n: number; state?: string; error?: { code: string; message: string; detail: unknown } }>;
  bind(n: number, o: Record<string, unknown>): { key?: string; error?: { code: string; detail: unknown } };
  release(n: number): void;
  binding(n: number): { key: string; mode: string; route: string } | null;
  route(n: number): string;
  title(n: number): string;
  state(n: number): string;
  hibernate(n: number): Promise<string>;
  resume(n: number): Promise<string>;
  reload(n: number): Promise<string>;
  navigate(n: number, route: string): Promise<void>;
  diagnostics(): { key: string; shim: string; counts: Record<string, number> }[];
  errors(): string[];
};
declare const rbf: Rbf;
type Probe = {
  push(url: string, state?: unknown): void;
  replace(url: string, state?: unknown): void;
  route(): string;
  pops: { route: string; state: unknown }[];
  go(n: number): void;
  back(): void;
  state(): unknown;
  length(): number;
  burst(n: number, prefix?: string): void;
  shim(): { bound: boolean; index: number; length: number } | null;
};
declare const probe: Probe;

const origin = "http://localhost:" + (process.env.GRAFT_PORT ?? 5300);

async function open(page: Page, path: string, options: Record<string, unknown> = {}) {
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  await page.addInitScript((v) => { if (location.hostname === "localhost") localStorage.setItem("rb-options", v); }, JSON.stringify(options));
  await page.goto(origin + path);
  await expect(page).toHaveTitle("ready", { timeout: 15_000 });
}
const hostUrl = (page: Page) => { const u = new URL(page.url()); return u.pathname + u.search + u.hash; };
const len = (page: Page) => page.evaluate(() => history.length);
async function app(page: Page, n: number) {
  const f = await (await page.$("#c-" + n + " iframe"))?.contentFrame();
  if (!f) throw new Error("no frame for instance " + n);
  await f.waitForFunction(() => typeof (globalThis as { probe?: unknown }).probe === "object", null, { timeout: 15_000 });
  return f;
}
const where = async (page: Page, n: number) => (await app(page, n)).evaluate(() => probe.route());
/** Waits until the app shows route and the host URL is url. */
async function at(page: Page, n: number, route: string, url: string) {
  await expect.poll(() => where(page, n).catch(() => "?"), { timeout: 5000 }).toBe(route);
  await expect.poll(() => hostUrl(page), { timeout: 5000 }).toBe(url);
}
async function mountProbe(page: Page, bind: Record<string, unknown> | null, o: { as?: string; history?: "isolated"; install?: Record<string, unknown> } = {}) {
  const id = await page.evaluate(([as, inst]) => rbf.install("probe", { ...(as ? { as } : {}), ...inst }), [o.as ?? "", o.install ?? {}] as const);
  const m = await page.evaluate(([id, bind, history]) => rbf.mount(id, { ...(bind ? { bind } : {}), ...(history ? { history } : {}) }), [id, bind, o.history ?? null] as const);
  expect(m.error, "mount").toBeUndefined();
  return m.n;
}
/** A push after a click in the app's frame (trusted input since the last push or pop). */
async function push(page: Page, n: number, url: string) {
  await page.frameLocator("#c-" + n + " iframe").locator("#where").click();
  await (await app(page, n)).evaluate((u) => probe.push(u), url);
}

test.describe("query parameter binding", () => {
  test("the app route travels in one host parameter, which the app's root leaves out", async ({ page }) => {
    await open(page, "/f/dash?x=1");
    const n = await mountProbe(page, { param: "panel" });
    await at(page, n, "/", "/f/dash?x=1");
    const L0 = await len(page);
    await push(page, n, "/42/edit?tab=a#x");
    await at(page, n, "/42/edit?tab=a#x", "/f/dash?x=1&panel=" + encodeURIComponent("/42/edit?tab=a#x"));
    expect(await len(page)).toBe(L0 + 1);
    await push(page, n, "/");
    await at(page, n, "/", "/f/dash?x=1");
    await page.goBack();
    await at(page, n, "/42/edit?tab=a#x", "/f/dash?x=1&panel=" + encodeURIComponent("/42/edit?tab=a#x"));
    // A deep link: a new page opens the app at the route of the parameter.
    await page.reload();
    await expect(page).toHaveTitle("ready");
    const m = await mountProbe(page, { param: "panel" });
    await at(page, m, "/42/edit?tab=a#x", "/f/dash?x=1&panel=" + encodeURIComponent("/42/edit?tab=a#x"));
  });

  test("a path binding and a parameter binding on one page share one line of host entries", async ({ page }) => {
    await open(page, "/f/p");
    const a = await mountProbe(page, { path: "/f/p" }, { as: "a" });
    const b = await mountProbe(page, { param: "panel" }, { as: "b" });
    const L0 = await len(page);
    await push(page, a, "/x");
    await at(page, a, "/x", "/f/p/x");
    await push(page, b, "/y");
    await at(page, b, "/y", "/f/p/x?panel=%2Fy");
    expect(await len(page)).toBe(L0 + 2);
    const popsA = await (await app(page, a)).evaluate(() => probe.pops.length);
    await page.goBack();
    await at(page, b, "/", "/f/p/x");
    expect(await where(page, a)).toBe("/x");
    // Only the binding whose route changed gets a pop.
    expect(await (await app(page, a)).evaluate(() => probe.pops.length)).toBe(popsA);
    await page.goBack();
    await at(page, a, "/", "/f/p");
    await page.goForward();
    await page.goForward();
    await at(page, b, "/y", "/f/p/x?panel=%2Fy");
    expect(await where(page, a)).toBe("/x");
  });

  test("one path binding per page, one binding per parameter", async ({ page }) => {
    await open(page, "/f/p");
    await mountProbe(page, { path: "/f/p" }, { as: "a" });
    await mountProbe(page, { param: "panel" }, { as: "b" });
    const idC = await page.evaluate(() => rbf.install("probe", { as: "c" }));
    const nested = await page.evaluate((id) => rbf.mount(id, { bind: { path: "/f/p/sub" } }), idC);
    expect(nested.error?.code).toBe("E_EXISTS");
    const idD = await page.evaluate(() => rbf.install("probe", { as: "d" }));
    const same = await page.evaluate((id) => rbf.mount(id, { bind: { param: "panel" } }), idD);
    expect(same.error?.code).toBe("E_EXISTS");
  });
});

test.describe("path binding", () => {
  test("app parameters named like the host's get the prefix, and come back without it", async ({ page }) => {
    await open(page, "/f/p?lang=zh");
    const bind = { path: "/f/p", hostParams: ["lang", "utm_*"] };
    const n = await mountProbe(page, bind);
    await at(page, n, "/", "/f/p?lang=zh");
    await push(page, n, "/42?lang=en&q=1");
    await at(page, n, "/42?lang=en&q=1", "/f/p/42?lang=zh&app.lang=en&q=1");
    await push(page, n, "/43?app.x=1&utm_source=a");
    await at(page, n, "/43?app.x=1&utm_source=a", "/f/p/43?lang=zh&app.app.x=1&app.utm_source=a");
    await page.reload();
    await expect(page).toHaveTitle("ready");
    const m = await mountProbe(page, bind);
    await at(page, m, "/43?app.x=1&utm_source=a", "/f/p/43?lang=zh&app.app.x=1&app.utm_source=a");
  });

  test("instance.navigate changes the host URL first, and the app follows", async ({ page }) => {
    await open(page, "/f/p");
    const n = await mountProbe(page, { path: "/f/p" });
    const L0 = await len(page);
    await page.evaluate((n) => rbf.navigate(n, "/z?k=1"), n);
    await at(page, n, "/z?k=1", "/f/p/z?k=1");
    expect(await len(page)).toBe(L0 + 1);
    await page.goBack();
    await at(page, n, "/", "/f/p");
  });

  test("hibernate, resume and reload keep the route and the history", async ({ page }) => {
    await open(page, "/f/p");
    const n = await mountProbe(page, { path: "/f/p" });
    await push(page, n, "/a");
    await push(page, n, "/b");
    await at(page, n, "/b", "/f/p/b");
    const L = await len(page);
    expect(await page.evaluate((n) => rbf.hibernate(n), n)).toBe("hibernated");
    expect(await page.evaluate((n) => rbf.resume(n), n)).toBe("ready");
    await at(page, n, "/b", "/f/p/b");
    expect(await len(page)).toBe(L);
    await page.goBack();
    await at(page, n, "/a", "/f/p/a");
    expect(await page.evaluate((n) => rbf.reload(n), n)).toBe("ready");
    await at(page, n, "/a", "/f/p/a");
    expect(await len(page)).toBe(L);
    await page.goForward();
    await at(page, n, "/b", "/f/p/b");
  });
});

test.describe("isolated", () => {
  test("the app's navigations make no host entries, and its back stays inside", async ({ page }) => {
    await open(page, "/f/p");
    const n = await mountProbe(page, null, { history: "isolated" });
    const L0 = await len(page);
    await push(page, n, "/a");
    await push(page, n, "/b");
    await expect.poll(() => where(page, n)).toBe("/b");
    expect(hostUrl(page)).toBe("/f/p");
    expect(await len(page)).toBe(L0);
    await (await app(page, n)).evaluate(() => probe.back());
    await expect.poll(() => where(page, n)).toBe("/a");
    expect(hostUrl(page)).toBe("/f/p");
  });
});

// React Router 8, as a data router and in Framework mode (SPA): the built test apps of apps.json, with their own
// controls (#to-a, #back, #where; see apps/). The scenario of apps.spec.ts covers their path binding.
test.describe("React Router 8", () => {
  const built = JSON.parse(readFileSync(new URL("./apps.json", import.meta.url), "utf8")) as Record<string, { dir: string }>;
  for (const name of ["rr8", "rr8-framework"]) {
    const has = existsSync(new URL("./" + built[name]!.dir, import.meta.url));
    const frame = (page: Page, n: number) => page.frameLocator("#c-" + n + " iframe");
    const shows = (page: Page, n: number, route: string) => expect(frame(page, n).locator("#where")).toHaveText(route, { timeout: 15_000 });

    test(name + ": bound by path: deep link, back and forward, reload, hibernate and resume", async ({ page }) => {
      test.skip(!has, "build it first: node route-binding/build.mjs " + name);
      await open(page, "/f/p/items/2?tab=x");
      const id = await page.evaluate((name) => rbf.install(name), name);
      const m = await page.evaluate((id) => rbf.mount(id, { bind: { path: "/f/p" } }), id);
      expect(m.error, "mount").toBeUndefined();
      await shows(page, m.n, "/items/2?tab=x");
      const L0 = await len(page);
      await frame(page, m.n).locator("#to-a").click();
      await shows(page, m.n, "/a");
      await frame(page, m.n).locator("#to-b").click();
      await shows(page, m.n, "/b");
      expect(hostUrl(page)).toBe("/f/p/b");
      expect(await len(page)).toBe(L0 + 2);
      await page.goBack();
      await shows(page, m.n, "/a");
      expect(hostUrl(page)).toBe("/f/p/a");
      await page.goForward();
      await shows(page, m.n, "/b");
      expect(await page.evaluate((n) => rbf.reload(n), m.n)).toBe("ready");
      await shows(page, m.n, "/b");
      expect(await page.evaluate((n) => rbf.hibernate(n), m.n)).toBe("hibernated");
      expect(await page.evaluate((n) => rbf.resume(n), m.n)).toBe("ready");
      await shows(page, m.n, "/b");
      await frame(page, m.n).locator("#back").click();
      await shows(page, m.n, "/a");
      expect(hostUrl(page)).toBe("/f/p/a");
      expect(await len(page)).toBe(L0 + 2);
    });

    test(name + ": isolated: the app's navigations make no host entries; its back and a reload stay inside", async ({ page }) => {
      test.skip(!has, "build it first: node route-binding/build.mjs " + name);
      await open(page, "/f/p");
      const id = await page.evaluate((name) => rbf.install(name), name);
      const m = await page.evaluate((id) => rbf.mount(id, { history: "isolated", route: "/items/2?tab=x" }), id);
      expect(m.error, "mount").toBeUndefined();
      await shows(page, m.n, "/items/2?tab=x");
      const L0 = await len(page);
      await frame(page, m.n).locator("#to-a").click();
      await shows(page, m.n, "/a");
      await frame(page, m.n).locator("#to-b").click();
      await shows(page, m.n, "/b");
      expect(hostUrl(page)).toBe("/f/p");
      expect(await len(page)).toBe(L0);
      await frame(page, m.n).locator("#back").click();
      await shows(page, m.n, "/a");
      expect(await page.evaluate((n) => rbf.reload(n), m.n)).toBe("ready");
      await shows(page, m.n, "/a");
      expect(hostUrl(page)).toBe("/f/p");
      expect(await len(page)).toBe(L0);
    });
  }
});

test.describe("manifest and compatibility", () => {
  test("an app that does not say routing.bindable cannot be bound", async ({ page }) => {
    await open(page, "/f/p");
    const id = await page.evaluate(() => rbf.install("probe", { manifest: { routing: { bindable: false } } }));
    const m = await page.evaluate((id) => rbf.mount(id, { bind: { path: "/f/p" } }), id);
    expect(m.error?.code).toBe("E_UNSUPPORTED_OPERATION");
    expect((m.error?.detail as { reason?: string })?.reason).toBe("not-bindable");
    const iso = await page.evaluate((id) => rbf.mount(id, { history: "isolated" }), id);
    expect(iso.error?.code).toBe("E_UNSUPPORTED_OPERATION");
  });

  test("an app without the SDK: the instance's title follows document.title, bound or isolated", async ({ page }) => {
    await open(page, "/f/t");
    const bound = await mountProbe(page, { path: "/f/t", title: true });
    await expect.poll(() => page.evaluate((n) => rbf.title(n), bound)).toBe("probe");
    await expect(page).toHaveTitle("probe");
    await (await app(page, bound)).evaluate(() => { document.title = "orders"; });
    await expect.poll(() => page.evaluate((n) => rbf.title(n), bound)).toBe("orders");
    await expect(page).toHaveTitle("orders");
    const iso = await mountProbe(page, null, { as: "iso", history: "isolated" });
    await expect.poll(() => page.evaluate((n) => rbf.title(n), iso)).toBe("probe");
    await (await app(page, iso)).evaluate(() => { document.querySelector("title")!.textContent = "report"; });
    await expect.poll(() => page.evaluate((n) => rbf.title(n), iso)).toBe("report");
  });

  test("an app without the SDK still becomes ready when bound", async ({ page }) => {
    await open(page, "/f/p", { readyTimeoutMs: 6000 });
    const id = await page.evaluate(() => rbf.install("probe"));
    const m = await page.evaluate((id) => rbf.mount(id, { bind: { path: "/f/p" } }), id);
    expect(m.error).toBeUndefined();
    await push(page, m.n, "/a");
    await at(page, m.n, "/a", "/f/p/a");
    await page.waitForTimeout(7000);
    expect(await page.evaluate((n) => rbf.state(n), m.n)).toBe("ready");
  });
});

test.describe("CSP", () => {
  const shimOf = async (page: Page, n: number) => (await app(page, n)).evaluate(() => probe.shim());

  test("the default policy: the shim is injected and binds", async ({ page }) => {
    await open(page, "/f/p");
    const n = await mountProbe(page, { path: "/f/p" });
    expect(await shimOf(page, n)).toMatchObject({ bound: true });
    await push(page, n, "/a");
    await at(page, n, "/a", "/f/p/a");
  });

  for (const enforceCsp of [true, false]) test("a nonce-only policy with 'strict-dynamic': the service worker's nonce lets the shim in" + (enforceCsp ? "" : " (the host does not enforce the policy)"), async ({ page }) => {
    // With enforceCsp the host puts the app's policy on the frame (CSP Embedded Enforcement): the runtime's responses must subsume it.
    await open(page, "/f/p", { enforceCsp });
    const csp = { "script-src": ["'strict-dynamic'", "'nonce-e2e'"] };
    const files = { "index.html": '<!doctype html><html><head><meta charset="utf-8"><title>probe</title><script src="/probe.js" nonce="e2e" defer></script></head><body><p id="where">?</p><p id="state"></p><button id="push-a">a</button><button id="push-b">b</button><button id="back">back</button></body></html>' };
    const n = await mountProbe(page, { path: "/f/p" }, { install: { manifest: { csp }, files } });
    expect(await shimOf(page, n)).toMatchObject({ bound: true });
    await push(page, n, "/a");
    await at(page, n, "/a", "/f/p/a");
  });

  test("a meta policy in the app's HTML that refuses the shim: mirror, or refuse", async ({ page }) => {
    // The policy lets the app's own scripts in by their nonce (the App SDK's modules inherit it), not
    // /__graft/history.js. Without the shim the binding mirrors the route the SDK reports, or with fallback "refuse"
    // fails. (A wildcard host source such as http://*.localhost:5300/probe.js does not match in Firefox.)
    await open(page, "/f/p", { readyTimeoutMs: 6000 });
    const meta = '<meta http-equiv="Content-Security-Policy" content="script-src \'nonce-meta\'">';
    const files = {
      "index.html": '<!doctype html><html><head><meta charset="utf-8">' + meta + '<title>probe</title><script nonce="meta" src="/probe.js" defer></script><script nonce="meta" type="module" src="/boot.js"></script></head><body><p id="where">?</p><p id="state"></p></body></html>',
      "boot.js": 'import { connect } from "/__graft/sdk/app.js";\n(await connect()).ready();\n',
    };
    const idM = await page.evaluate((files) => rbf.install("probe", { as: "m", files }), files);
    const m = await page.evaluate((id) => rbf.mount(id, { bind: { path: "/f/p" } }), idM);
    expect(m.error).toBeUndefined();
    expect(await (await app(page, m.n)).evaluate(() => probe.shim())).toBeNull();
    await expect.poll(async () => (await page.evaluate(() => rbf.diagnostics()))[0]?.shim, { timeout: 10_000 }).toBe("mirror");
    await push(page, m.n, "/a");
    await expect.poll(() => hostUrl(page)).toBe("/f/p/a");
    const idR = await page.evaluate((files) => rbf.install("probe", { as: "r", files }), files);
    const r = await page.evaluate((id) => rbf.mount(id, { bind: { param: "panel", fallback: "refuse" } }), idR);
    await expect.poll(() => page.evaluate((n) => rbf.binding(n), r.n), { timeout: 10_000 }).toBeNull();
  });
});
