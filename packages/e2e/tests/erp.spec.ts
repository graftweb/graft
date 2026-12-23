// examples/erp as an end-to-end scenario: an app generated in the page, packed and checked with @graftweb/pack,
// previewed as a draft with read access to a shared domain, vetoing a delete, then published.
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

const APP = "com.acme.erp.overdue-board";
const log = (page: Page) => page.locator("#log");

test("generate, check, preview a draft, veto a delete, publish", async ({ page }) => {
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  await page.goto("/examples/erp/");
  await expect(page.locator("#status")).toHaveText("ready", { timeout: 15_000 });
  await expect(page.locator("#capabilities")).toContainText("erp.listOrders");

  await page.click("#generate");
  await expect(page.locator("#code")).toHaveValue(/erp\.beforeDelete/);
  await page.click("#check");
  await expect(log(page)).toContainText("check: ok");

  await page.click("#preview");
  await expect(log(page)).toContainText("preview " + APP + "--draft-1", { timeout: 15_000 });
  const draft = page.frameLocator("#draft iframe");
  await expect(draft.locator("#total")).toHaveText("Total overdue: 615", { timeout: 15_000 });

  // The draft vetoes deleting an overdue order, and lets another go.
  await page.click('button[data-order="1002"]');
  await expect(page.locator("#notice")).toHaveText("Not deleted: order 1002 is overdue");
  await page.click('button[data-order="1001"]');
  await expect(log(page)).toContainText("deleted 1001");
  await expect(page.locator('button[data-order="1001"]')).toHaveCount(0);

  await page.click("#publish");
  await expect(log(page)).toContainText("published " + APP + " 0.1.1", { timeout: 15_000 });
  const published = page.frameLocator("#published iframe");
  await expect(published.locator("#total")).toHaveText("Total overdue: 615", { timeout: 15_000 });
  await page.click('button[data-order="1003"]');
  await expect(page.locator("#notice")).toHaveText("Not deleted: order 1003 is overdue");
});
