// Measurements of docs/design/01 "实测" (run with GRAFT_MEASURE=1; not part of the regular suite).
import { expect, test } from "@playwright/test";
import type { Frame, Page } from "@playwright/test";

declare const graftTest: {
  install(files: Record<string, string>): Promise<{ contentHash: string }>;
  mount(appId: string, o?: { route?: string }): Promise<{ instanceId: string; direct: boolean }>;
  state(): { hellos: unknown[] };
};

test.skip(!process.env.GRAFT_MEASURE, "measurements run with GRAFT_MEASURE=1");

const many = (n: number, size: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => ["f/" + i + ".js", "/*" + i + "*/" + "x".repeat(size)]));
const app = (id: string, extra: Record<string, string> = {}) => ({
  "graft.json": JSON.stringify({ graft: 1, id, version: "1.0.0" }),
  "index.html": '<!doctype html><h1 id="v">1</h1><script src="/app.js"></script>',
  "app.js": "document.body.dataset.ready = '1';",
  ...extra,
});

async function ready(frame: Frame) {
  await expect.poll(() => frame.evaluate(() => document.body?.dataset.ready ?? null).catch(() => null), { timeout: 30_000 }).toBe("1");
}
async function timeMount(page: Page, appId: string) {
  const t0 = Date.now();
  const info = await page.evaluate((a) => graftTest.mount(a), appId);
  const frame = (await (await page.waitForSelector("#" + info.instanceId, { state: "attached" })).contentFrame())!;
  await ready(frame);
  return { ms: Date.now() - t0, frame, direct: info.direct };
}

test("load timings and cache costs", async ({ page, browserName }) => {
  const rt = process.env.GRAFT_E2E_RUNTIME;
  await page.goto("/" + (rt ? "?runtime=" + encodeURIComponent(rt) : ""));
  await expect(page).toHaveTitle("ready");
  const out: Record<string, unknown> = { browser: browserName, version: page.context().browser()?.version(), runtime: rt ?? "local" };

  await page.evaluate((f) => graftTest.install(f), app("com.measure.small"));
  const cold = await timeMount(page, "com.measure.small");
  const warm = await timeMount(page, "com.measure.small");
  out.smallApp = { coldMs: cold.ms, warmDirectMs: warm.ms, warmDirect: warm.direct };

  await page.evaluate((f) => graftTest.install(f), app("com.measure.many", many(300, 1000)));
  const coldMany = await timeMount(page, "com.measure.many");
  out.app300Files = { coldMs: coldMany.ms };

  // Inside a runtime origin: per-entry cache.put against one pack, and reading pack slices.
  out.cache = await cold.frame.evaluate(async () => {
    const c = await caches.open("measure");
    const body = "x".repeat(1000);
    let t = performance.now();
    for (let i = 0; i < 300; i++) await c.put("/m/" + i, new Response(body));
    const put300 = performance.now() - t;
    t = performance.now();
    await Promise.all(Array.from({ length: 300 }, (_, i) => c.put("/p/" + i, new Response(body))));
    const put300Parallel = performance.now() - t;
    t = performance.now();
    await c.put("/pack", new Response(new Blob(Array.from({ length: 300 }, () => body))));
    const putPack = performance.now() - t;
    t = performance.now();
    for (let i = 0; i < 300; i++) await (await c.match("/m/" + i))!.text();
    const read300 = performance.now() - t;
    t = performance.now();
    const pack = await (await c.match("/pack"))!.blob();
    for (let i = 0; i < 300; i++) await pack.slice(i * 1000, i * 1000 + 1000).text();
    const readSlices = performance.now() - t;
    await caches.delete("measure");
    const r = (x: number) => Math.round(x * 10) / 10;
    return { put300: r(put300), put300Parallel: r(put300Parallel), putPack: r(putPack), read300: r(read300), readPackSlices300: r(readSlices) };
  });

  // Requests through the service worker: 300 small files served from packs.
  out.swServe300 = await coldMany.frame.evaluate(async () => {
    const t = performance.now();
    await Promise.all(Array.from({ length: 300 }, (_, i) => fetch("/f/" + i + ".js").then((r) => r.text())));
    return Math.round(performance.now() - t);
  });

  // Does the worker bind navigations to their client (FetchEvent.resultingClientId)?
  out.resultingClientId = await cold.frame.evaluate(() => new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = (e) => { const v = (e.data as { v: { bindings: Record<string, string>; self: string } }).v; resolve(v.self in v.bindings); };
    navigator.serviceWorker.controller!.postMessage({ type: "state" }, [ch.port2]);
  }));
  console.log("GRAFT_MEASURE " + JSON.stringify(out));
});
