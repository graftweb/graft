// @graftweb/devtools on the examples' demo host: the panel lists instances and collects an app's errors.
import { expect, test } from "@playwright/test";

test("the devtools panel shows instances and an app's error", async ({ page }) => {
  await page.goto("/examples/host/");
  await expect(page.locator("#status")).toHaveText("ready", { timeout: 15_000 });
  await page.click("#install");
  await expect(page.locator("#log")).toContainText("installed dev.graft.example.orders", { timeout: 15_000 });
  await page.click("#mount-notes");
  const notes = page.frameLocator("#notes iframe");
  await expect(notes.locator("#overdue")).toHaveText("Globex: 540, Initech: 75", { timeout: 15_000 });

  await page.click("#devtools");
  const panel = page.locator("[data-graft-devtools] main");
  await expect(panel).toContainText("dev.graft.example.notes", { timeout: 5_000 });
  await expect(panel).toContainText("ready");

  await notes.locator("#fail").click();
  await page.locator("[data-graft-devtools] button[data-tab=errors]").click();
  await expect(panel).toContainText("an error the host sees", { timeout: 5_000 });

  await page.locator("[data-graft-devtools] button[data-tab=storage]").click();
  await expect(panel).toContainText("app:dev.graft.example.notes", { timeout: 5_000 });

  // The router's tables and its message log.
  await page.locator("[data-graft-devtools] button[data-tab=subscriptions]").click();
  await expect(panel).toContainText("demo.listOrders", { timeout: 5_000 });
  await expect(panel).toContainText("demo.orderChanged");
  await page.locator("[data-graft-devtools] button[data-tab=messages]").click();
  await page.click("#emit");
  await expect(panel).toContainText("demo.listOrders", { timeout: 5_000 });
});
