// SQLite on Graft storage in an app (docs/design/03 §3.5.3): create, fill, reload the host, query.
import { expect, test, type Page } from "@playwright/test";

declare const bench: any;

async function openHost(page: Page) {
  await page.goto("/bench.html?storage=" + (process.env.GRAFT_SQLITE_STORAGE ?? "worker"));
  await expect(page).toHaveTitle("bench ready", { timeout: 30_000 });
}

test("sqlite: create a table, insert 10 000 rows, reload the page, query", async ({ page, browserName }) => {
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  if (process.env.GRAFT_E2E_TRACE) page.on("console", (m) => console.log("console", m.text()));
  if (process.env.GRAFT_E2E_TRACE) page.on("response", (r) => r.status() >= 400 && console.log("resp", r.status(), r.url()));
  await openHost(page);
  await page.evaluate(() => bench.installSqlite("com.bench.sql"));
  let id = (await page.evaluate(() => bench.mount("com.bench.sql"))).instanceId;
  // Whole writes (a small database), and page writes with the journal (snapshotBytes 0).
  const fill = await page.evaluate((i) => bench.call(i, "sql.fill", { rows: 10_000 }), id);
  const fillPages = await page.evaluate((i) => bench.call(i, "sql.fill", { rows: 10_000, name: "pages.db", snapshotBytes: 0 }), id);
  expect(fill.bytes).toBeGreaterThan(100_000);
  expect(fillPages.bytes).toBe(fill.bytes);
  await openHost(page);
  id = (await page.evaluate(() => bench.mount("com.bench.sql"))).instanceId;
  for (const [name, snap] of [["app.db", undefined], ["pages.db", 0]] as const) {
    const q = await page.evaluate(([i, n, b]) => bench.call(i, "sql.query", b === null ? { name: n } : { name: n, snapshotBytes: b }), [id, name, snap ?? null] as const);
    expect(q.count).toBe(10_000);
    expect(q.sum).toBe(100 * (99 * 100) / 2 + 100);
    expect(q.top).toBe("item 98");
    console.log("SQLITE " + browserName + " " + name + " " + JSON.stringify({ fill: name === "app.db" ? fill : fillPages, query: q }));
  }
});
