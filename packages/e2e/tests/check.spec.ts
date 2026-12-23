// The browser check page (examples/check/) runs in every engine and its probes pass.
import { expect, test } from "@playwright/test";

test("browser check page", async ({ page, browserName }) => {
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  await page.goto("/examples/check/");
  await expect(page).toHaveTitle("check done", { timeout: 90_000 });
  const report = await page.evaluate(() => (globalThis as unknown as { graftCheck: { results: Array<{ group: string; name: string; ok: boolean | null; error?: string }> } }).graftCheck);
  const failed = report.results.filter((r) => r.ok === false).map((r) => r.name + ": " + (r.error ?? ""));
  // Playwright's WebKit has no OPFS in its ephemeral contexts.
  const expected = browserName === "webkit" ? failed.filter((f) => !f.startsWith("OPFS")) : failed;
  expect(expected).toEqual([]);
  for (const name of ["createHost", "install and mount (cold)", "service worker and caches in the iframe", "call round trip (median of 50)", "transfer an ArrayBuffer", "PortStream 16 MiB", "app storage through the host"]) {
    expect(report.results.find((r) => r.name === name)?.ok, name).toBe(true);
  }
  await expect(page.locator("#copy")).toBeEnabled();
});
