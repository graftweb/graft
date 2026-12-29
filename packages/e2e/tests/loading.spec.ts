import { expect, test } from "@playwright/test";
import type { Frame, Page } from "@playwright/test";

type Api = {
  install(files: Record<string, string>, o?: { activate?: boolean }): Promise<{ appId: string; version: string; contentHash: string }>;
  origin(appId: string): Promise<string>;
  mount(appId: string, o?: { route?: string; version?: string; direct?: boolean; op?: "prefetch" | "purge" }): Promise<{ instanceId: string; src: string; direct: boolean; sandbox: string }>;
  unmount(id: string): void;
  state(): { errors: unknown[]; readies: string[]; hellos: { instanceId: string; role: string }[]; diags: { instanceId: string; messages: string[] }[]; windowMessages: string[] };
};
declare const graftTest: Api;

const app = (id: string, version: string, extra: Record<string, string> = {}, manifest: object = {}) => ({
  "graft.json": JSON.stringify({ graft: 1, id, version, ...manifest }),
  "index.html": '<!doctype html><meta charset="utf-8"><title>' + id + '</title><h1 id="v">' + version + '</h1><script src="/app.js"></script>',
  "app.js": "document.body.dataset.path = location.pathname + location.search;",
  ...extra,
});

/** GRAFT_E2E_RUNTIME=https://{app}.graftrun.top runs the suite against that runtime origin instead of the local one. */
async function open(page: Page) {
  const rt = process.env.GRAFT_E2E_RUNTIME;
  await page.goto("/" + (rt ? "?runtime=" + encodeURIComponent(rt) : ""));
  await expect(page).toHaveTitle("ready");
}

async function mount(page: Page, appId: string, o: Parameters<Api["mount"]>[1] = {}): Promise<{ frame: Frame; info: Awaited<ReturnType<Api["mount"]>> }> {
  const info = await page.evaluate(([a, opts]) => graftTest.mount(a, opts), [appId, o] as const);
  const el = await page.waitForSelector("#" + info.instanceId, { state: "attached" });
  const frame = (await el.contentFrame())!;
  return { frame, info };
}

/** The app's version heading once its page has run (frame.evaluate goes around the loader page's strict CSP). */
async function appVersion(frame: Frame) {
  const read = () => frame.evaluate(() => (document.body?.dataset.path ? document.querySelector("#v")?.textContent ?? null : null)).catch(() => null);
  await expect.poll(read, { timeout: 15_000 }).not.toBeNull();
  return read();
}

test.beforeEach(async ({ page }) => {
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  if (process.env.GRAFT_E2E_TRACE) {
    page.on("response", (r) => { if (r.request().isNavigationRequest()) console.log("nav", r.status(), r.fromServiceWorker() ? "sw" : "net", r.url()); });
    page.on("console", (m) => console.log("console", m.text()));
  }
});

test("cold load: loader, service worker, then the app at its route", async ({ page }) => {
  await open(page);
  await page.evaluate((f) => graftTest.install(f), app("com.acme.cold", "1.0.0"));
  const { frame, info } = await mount(page, "com.acme.cold", { route: "/orders/42?tab=2" });
  expect(info.direct).toBe(false);
  expect(info.src).toContain("/__graft/init?to=");
  expect(await appVersion(frame)).toBe("1.0.0");
  const origin = await page.evaluate(() => graftTest.origin("com.acme.cold"));
  expect(frame.url()).toBe(origin + "/orders/42?tab=2");
  const r = await frame.evaluate(async () => {
    const res = await fetch("/app.js");
    const html = await fetch("/");
    const env = await (await fetch("/__graft/env.json")).json();
    return {
      controlled: !!navigator.serviceWorker.controller,
      type: res.headers.get("content-type"), nosniff: res.headers.get("x-content-type-options"),
      csp: html.headers.get("content-security-policy"), env,
      path: document.body.dataset.path,
    };
  });
  expect(r.controlled).toBe(true);
  expect(r.type).toBe("text/javascript; charset=utf-8");
  expect(r.nosniff).toBe("nosniff");
  expect(r.csp).toContain("frame-ancestors http://localhost:");
  expect(r.env).toMatchObject({ appId: "com.acme.cold", version: "1.0.0" });
  expect(r.path).toBe("/orders/42?tab=2");
  const st = await page.evaluate(() => graftTest.state());
  expect(st.errors).toEqual([]);
  expect(st.hellos.map((h) => h.role)).toEqual(["loader"]);
});

test("warm start opens the app directly", async ({ page }) => {
  await open(page);
  await page.evaluate((f) => graftTest.install(f), app("com.acme.warm", "1.0.0"));
  const a = await mount(page, "com.acme.warm");
  await appVersion(a.frame);
  const b = await mount(page, "com.acme.warm", { route: "/x" });
  expect(b.info.direct).toBe(true);
  expect(await appVersion(b.frame)).toBe("1.0.0");
  expect((await page.evaluate(() => graftTest.state())).hellos.length).toBe(1);
});

test("routing: SPA fallback, static 404, redirects", async ({ page }) => {
  await open(page);
  await page.evaluate((f) => graftTest.install(f), app("com.acme.routes", "1.0.0", { "docs/index.html": "docs", "404.html": "custom 404", "about.html": "about" }));
  const { frame } = await mount(page, "com.acme.routes");
  await appVersion(frame);
  const r = await frame.evaluate(async () => {
    // The final URL, not Response.redirected: WebKit does not set it for redirects a service worker answers.
    // HTML documents start with the runtime's context.js.
    const get = async (p: string, init?: RequestInit) => { const x = await fetch(p, init); return [x.status, (await x.text()).replace('<script src="/__graft/context.js"></script>', "").slice(0, 20), new URL(x.url).pathname]; };
    return { about: await get("/about"), docs: await get("/docs"), missingAsset: await get("/missing.js"), envOk: (await fetch("/__graft/env.json")).status };
  });
  expect(r.about).toEqual([200, "about", "/about"]);
  expect(r.docs).toEqual([200, "docs", "/docs/"]);
  expect(r.missingAsset).toEqual([404, "custom 404", "/missing.js"]);
});

test("range requests on large files", async ({ page }) => {
  await open(page);
  const big = "0123456789".repeat(10_000);
  await page.evaluate((f) => graftTest.install(f), app("com.acme.range", "1.0.0", { "big.txt": big }));
  const { frame } = await mount(page, "com.acme.range");
  await appVersion(frame);
  const r = await frame.evaluate(async () => {
    const x = await fetch("/big.txt", { headers: { range: "bytes=10-19" } });
    const all = await fetch("/big.txt");
    const bad = await fetch("/big.txt", { headers: { range: "bytes=999999-" } });
    return [x.status, x.headers.get("content-range"), await x.text(), (await all.text()).length, bad.status];
  });
  expect(r).toEqual([206, "bytes 10-19/100000", "0123456789", 100000, 416]);
});

test("self-heals after its caches and service worker are gone", async ({ page }) => {
  await open(page);
  await page.evaluate((f) => graftTest.install(f), app("com.acme.heal", "1.0.0"));
  const { frame } = await mount(page, "com.acme.heal", { route: "/deep/link" });
  await appVersion(frame);
  await frame.evaluate(async () => {
    for (const k of await caches.keys()) await caches.delete(k);
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
    document.body.dataset.path = "";
    location.reload();
  });
  expect(await appVersion(frame)).toBe("1.0.0");
  expect(new URL(frame.url()).pathname).toBe("/deep/link");
  const roles = (await page.evaluate(() => graftTest.state())).hellos.map((h) => h.role);
  expect(roles).toEqual(["loader", "loader"]);
});

test("self-heals after its service worker is gone and its caches stay", async ({ page }) => {
  // WebKit: once the registration is gone, the caches that existed then no longer reach the new worker.
  await open(page);
  await page.evaluate((f) => graftTest.install(f), app("com.acme.rereg", "1.0.0"));
  const { frame } = await mount(page, "com.acme.rereg", { route: "/deep/link" });
  await appVersion(frame);
  await frame.evaluate(async () => {
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
    document.body.dataset.path = "";
    location.reload();
  });
  expect(await appVersion(frame)).toBe("1.0.0");
  expect(new URL(frame.url()).pathname).toBe("/deep/link");
});

test("an instance keeps the version it loaded while a newer one is current", async ({ page }) => {
  await open(page);
  await page.evaluate((f) => graftTest.install(f), app("com.acme.ver", "1.0.0", { "old.js": "old" }));
  const a = await mount(page, "com.acme.ver");
  expect(await appVersion(a.frame)).toBe("1.0.0");
  await page.evaluate((f) => graftTest.install(f), app("com.acme.ver", "2.0.0", { "new.js": "new" }));
  const b = await mount(page, "com.acme.ver");
  expect(b.info.direct).toBe(false);
  expect(await appVersion(b.frame)).toBe("2.0.0");
  // What the frame's service worker knows, and what its caches hold: printed when the statuses are not the expected ones
  // (or always, with GRAFT_E2E_TRACE), since a failure here has only been seen against a real runtime origin.
  const swState = (fr: Frame) => fr.evaluate(async () => {
    const controller = navigator.serviceWorker.controller;
    const state = controller
      ? await new Promise((resolve) => {
          const ch = new MessageChannel();
          ch.port1.onmessage = (e) => resolve(e.data);
          controller.postMessage({ type: "state" }, [ch.port2]);
          setTimeout(() => resolve("no answer"), 3000);
        })
      : null;
    const keys: Record<string, string[]> = {};
    for (const name of await caches.keys()) keys[name] = (await (await caches.open(name)).keys()).map((r) => new URL(r.url).pathname);
    return { controlled: !!controller, state, caches: keys };
  });
  const fetched = (fr: Frame, path: string) => fr.evaluate(async (p) => {
    const r = await fetch(p);
    return { status: r.status, body: r.ok ? "" : (await r.text()).slice(0, 200) };
  }, path);
  const oldInA = await fetched(a.frame, "/old.js");
  const oldInB = await fetched(b.frame, "/old.js");
  const newInB = await fetched(b.frame, "/new.js");
  const statuses = [oldInA.status, oldInB.status, newInB.status];
  if (process.env.GRAFT_E2E_TRACE || statuses.join() !== "200,404,200") {
    console.log("version pinning:", JSON.stringify({ oldInA, oldInB, newInB, a: await swState(a.frame), b: await swState(b.frame) }));
  }
  expect(statuses).toEqual([200, 404, 200]);
});

test("apps run on separate origins and cannot reach each other", async ({ page }) => {
  await open(page);
  await page.evaluate((f) => graftTest.install(f), app("com.acme.one", "1.0.0"));
  await page.evaluate((f) => graftTest.install(f), app("com.acme.two", "1.0.0"));
  const one = await mount(page, "com.acme.one");
  const two = await mount(page, "com.acme.two");
  await appVersion(one.frame);
  await appVersion(two.frame);
  expect(new URL(one.frame.url()).origin).not.toBe(new URL(two.frame.url()).origin);
  const reach = await one.frame.evaluate(() => {
    try { return String((window.parent.frames[1] as Window).document.title); } catch (e) { return "blocked: " + (e as Error).name; }
  });
  expect(reach).toMatch(/^blocked/);
  expect(one.info.sandbox).not.toContain("allow-top-navigation");
});

test("prefetch pushes the package without opening the app", async ({ page }) => {
  await open(page);
  await page.evaluate((f) => graftTest.install(f), app("com.acme.pre", "1.0.0"));
  await mount(page, "com.acme.pre", { op: "prefetch" });
  await expect.poll(() => page.evaluate(() => graftTest.state().readies.length)).toBe(1);
  const b = await mount(page, "com.acme.pre");
  expect(b.info.direct).toBe(true);
  expect(await appVersion(b.frame)).toBe("1.0.0");
});

test("diagnostics.early reports errors from before the app connects", async ({ page }) => {
  await open(page);
  await page.evaluate((f) => graftTest.install(f), app("com.acme.early", "1.0.0", {
    "index.html": '<!doctype html><html><head><title>e</title></head><body><h1 id="v">1.0.0</h1><script src="/app.js"></script><script src="/boom.js"></script></body></html>',
    "boom.js": "throw new Error('boom at start')",
  }, { diagnostics: { early: true } }));
  const { frame } = await mount(page, "com.acme.early");
  expect(await appVersion(frame)).toBe("1.0.0");
  await expect.poll(() => page.evaluate(() => graftTest.state().diags.flatMap((d) => d.messages).join("|"))).toContain("boom at start");
  const html = await frame.evaluate(async () => (await fetch("/")).text());
  expect(html).toContain('<head><script src="/__graft/context.js"></script><script src="/__graft/early.js"></script><title>');
});

test("an app's SVG runs script only where the host frames it, not inside another app", async ({ page }) => {
  await open(page);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>top.postMessage("svg-ran:" + (parent === top ? "host" : "nested"), "*")</script></svg>';
  await page.evaluate((f) => graftTest.install(f), app("com.acme.victim", "1.0.0", { "evil.svg": svg }));
  const victim = await page.evaluate(() => graftTest.origin("com.acme.victim"));
  // Positive control: framed by the host (an allowed ancestor), the document runs.
  await mount(page, "com.acme.victim", { route: "/evil.svg" });
  await expect.poll(() => page.evaluate(() => graftTest.state().windowMessages)).toContain("svg-ran:host");
  // Once the app's page runs: before, the frame may still be navigating from the loader page.
  const plain = await mount(page, "com.acme.victim");
  await appVersion(plain.frame);
  const headers = await plain.frame.evaluate(async () => {
    const r = (p: string) => fetch(p).then((x) => x.headers.get("content-security-policy"));
    return { svg: await r("/evil.svg"), js: await r("/app.js") };
  });
  expect(headers.svg).toContain("frame-ancestors http://localhost:");
  expect(headers.svg).toContain("script-src");
  expect(headers.js).toMatch(/^frame-ancestors http:\/\/localhost:\d+$/);
  // Attack: another app frames it. frame-ancestors lists the host only, so the document does not load there.
  await page.evaluate((f) => graftTest.install(f), app("com.acme.attacker", "1.0.0", {
    "app.js": "const f = document.createElement('iframe'); f.src = new URLSearchParams(location.search).get('target'); document.body.append(f); document.body.dataset.path = location.pathname;",
  }));
  const before = (await page.evaluate(() => graftTest.state().windowMessages)).length;
  const attacker = await mount(page, "com.acme.attacker", { route: "/?target=" + encodeURIComponent(victim + "/evil.svg") });
  await appVersion(attacker.frame);
  await page.waitForTimeout(1500);
  expect((await page.evaluate(() => graftTest.state().windowMessages)).slice(before)).not.toContain("svg-ran:nested");
});
