// Route binding features on the real host and runtime (graft/features.ts, graft/server.mjs), with the probe app
// (graft/probe/: the bare History API): query parameter bindings, a path and parameter bindings on one page, host
// parameters and the app parameter prefix, uniqueness, go() clamping, the push rate limit, a traversal racing a push,
// hibernate / resume / reload, isolated, instance.navigate, the manifest's routing.bindable, CSP and an app without
// the SDK.
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

type Rbf = {
  install(name: string, o?: { as?: string; manifest?: Record<string, unknown>; files?: Record<string, string>; sdk?: boolean }): Promise<string>;
  mount(appId: string, o?: Record<string, unknown>): Promise<{ n: number; state?: string; error?: { code: string; message: string; detail: unknown } }>;
  bind(n: number, o: Record<string, unknown>): { key?: string; error?: { code: string; detail: unknown } };
  release(n: number): void;
  binding(n: number): { key: string; mode: string; route: string } | null;
  route(n: number): string;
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
const push = async (page: Page, n: number, url: string) => (await app(page, n)).evaluate((u) => probe.push(u), url);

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

  test("the app's go() stays within the entries bindings made", async ({ page }) => {
    await page.goto(origin + "/elsewhere");
    await open(page, "/f/p");
    const n = await mountProbe(page, { path: "/f/p" });
    await push(page, n, "/a");
    await push(page, n, "/b");
    await at(page, n, "/b", "/f/p/b");
    await (await app(page, n)).evaluate(() => probe.go(-10));
    await page.waitForTimeout(1000);
    expect(new URL(page.url()).pathname.startsWith("/f/p")).toBe(true);
    await at(page, n, "/", "/f/p");
  });

  test("pushes beyond the rate limit become replaces", async ({ page }) => {
    await open(page, "/f/p");
    const n = await mountProbe(page, { path: "/f/p" });
    const L0 = await len(page);
    await (await app(page, n)).evaluate(() => probe.burst(100));
    await at(page, n, "/n/100", "/f/p/n/100");
    const added = (await len(page)) - L0;
    expect(added).toBeGreaterThan(0);
    expect(added).toBeLessThanOrEqual(31);
  });

  test("a host traversal while an app push is in flight: app and host agree afterwards", async ({ page }) => {
    await open(page, "/f/p");
    const n = await mountProbe(page, { path: "/f/p" });
    await push(page, n, "/a");
    await push(page, n, "/b");
    await at(page, n, "/b", "/f/p/b");
    const f = await app(page, n);
    await Promise.all([f.evaluate(() => probe.push("/c")), page.evaluate(() => history.back())]);
    await page.waitForTimeout(1000);
    const url = hostUrl(page);
    expect(["/f/p/a", "/f/p/c", "/f/p/b"]).toContain(url);
    await at(page, n, url.slice("/f/p".length) || "/", url);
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

  test("an app without the SDK still becomes ready when bound", async ({ page }) => {
    await open(page, "/f/p", { readyTimeoutMs: 6000 });
    const id = await page.evaluate(() => rbf.install("probe", { sdk: false }));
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

  test("a nonce-only policy with 'strict-dynamic': the service worker's nonce lets the shim in", async ({ page }) => {
    await open(page, "/f/p");
    const csp = { "script-src": ["'strict-dynamic'", "'nonce-e2e'"] };
    const files = { "index.html": '<!doctype html><html><head><meta charset="utf-8"><title>probe</title><script src="/probe.js" nonce="e2e" defer></script></head><body><p id="where">?</p><p id="state"></p><button id="push-a">a</button><button id="push-b">b</button><button id="back">back</button>' +
      '<script type="module" nonce="e2e">import { connect } from "/__graft/sdk/app.js"; (await connect()).ready();</script></body></html>' };
    const n = await mountProbe(page, { path: "/f/p" }, { install: { manifest: { csp }, files } });
    expect(await shimOf(page, n)).toMatchObject({ bound: true });
    await push(page, n, "/a");
    await at(page, n, "/a", "/f/p/a");
  });

  test("a meta policy in the app's HTML that refuses the shim: mirror, or refuse", async ({ page }) => {
    await open(page, "/f/p", { readyTimeoutMs: 6000 });
    const meta = '<meta http-equiv="Content-Security-Policy" content="script-src \'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\' ' + origin.replace("localhost", "*.localhost") + '/probe.js">';
    const files = { "index.html": '<!doctype html><html><head><meta charset="utf-8">' + meta + '<title>probe</title><script src="/probe.js" defer></script></head><body><p id="where">?</p><p id="state"></p></body></html>' };
    const idM = await page.evaluate((files) => rbf.install("probe", { as: "m", files }), files);
    const m = await page.evaluate((id) => rbf.mount(id, { bind: { path: "/f/p" } }), idM);
    expect(m.error).toBeUndefined();
    await expect.poll(async () => (await page.evaluate(() => rbf.diagnostics()))[0]?.shim, { timeout: 10_000 }).toBe("mirror");
    const idR = await page.evaluate((files) => rbf.install("probe", { as: "r", files }), files);
    const r = await page.evaluate((id) => rbf.mount(id, { bind: { param: "panel", fallback: "refuse" } }), idR);
    expect(r.error?.code ?? "").not.toBe("");
  });
});
