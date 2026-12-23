import { expect, test } from "@playwright/test";

type Api = {
  install(files: Record<string, string>): Promise<{ appId: string; version: string; contentHash: string }>;
  mount(appId: string, o?: { route?: string }): Promise<{ instanceId: string }>;
};
declare const graftTest: Api;

// An app without a build step imports the SDK the runtime origin serves (docs/design/01 §3.4).
test("the runtime origin serves the app SDK, its storage chunk loaded on demand", async ({ page }) => {
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  await page.goto("/");
  await expect(page).toHaveTitle("ready");
  await page.evaluate((f) => graftTest.install(f), {
    "graft.json": JSON.stringify({ graft: 1, id: "com.acme.sdk", version: "1.0.0" }),
    "index.html":
      '<!doctype html><meta charset="utf-8"><title>sdk</title><script type="module" src="/main.js"></script>',
    "main.js": [
      'import * as sdk from "/__graft/sdk/app.js";',
      "document.body.dataset.sdk = [typeof sdk.connect, typeof sdk.defineContract, typeof sdk.transfer].join(',');",
      "const before = performance.getEntriesByType('resource').filter((e) => e.name.includes('/__graft/sdk/chunks/storage-')).length;",
      "document.body.dataset.storageBefore = String(before);",
    ].join("\n"),
  });
  const { instanceId } = await page.evaluate(() => graftTest.mount("com.acme.sdk"));
  const frame = (await (await page.waitForSelector("#" + instanceId, { state: "attached" })).contentFrame())!;
  const read = () => frame.evaluate(() => document.body?.dataset.sdk ?? null).catch(() => null);
  await expect.poll(read, { timeout: 15_000 }).toBe("function,function,function");
  // Apps that do not use storage do not download its chunk.
  expect(await frame.evaluate(() => document.body.dataset.storageBefore)).toBe("0");
  const headers = await frame.evaluate(async () => {
    const r = await fetch("/__graft/sdk/app.js");
    return { status: r.status, type: r.headers.get("content-type"), corp: r.headers.get("cross-origin-resource-policy") };
  });
  expect(headers).toEqual({ status: 200, type: "text/javascript; charset=utf-8", corp: "cross-origin" });
});
