// SQLite on Graft storage in an app (docs/design/03 §3.5.3): create, fill, reload the host, query.
import { expect, test, type Page } from "@playwright/test";

declare const bench: any;

async function openHost(page: Page, storage = process.env.GRAFT_SQLITE_STORAGE ?? "worker") {
  await page.goto("/bench.html?storage=" + storage);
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

// Crash injection: transactions commit back to back while the host terminates the instance or the
// tab closes (with the storage engine in it). Reopened, the database must pass integrity_check, hold
// whole transactions only, none missing in between, and every one the app had flushed.
for (const storage of ["worker", "page"] as const) {
  for (const [mode, snapshotBytes] of [["whole", undefined], ["pages", 0]] as const) {
    test(`sqlite crash injection: ${mode} writes, storage engine ${storage === "worker" ? "in the worker" : "on the page"}`, async ({ browser }) => {
      test.setTimeout(120_000);
      // A context of its own: a storage keeps the backend it was first opened with.
      const context = await browser.newContext();
      let page = await context.newPage();
      page.on("pageerror", (e) => console.log("pageerror", e.message));
      await openHost(page, storage);
      await page.evaluate(() => bench.installSqlite("com.bench.crash"));
      const args = { name: "crash-" + mode + ".db", ...(snapshotBytes === undefined ? {} : { snapshotBytes }) };
      let flushed = -1;
      const rounds = 8;
      let hot = 0;
      for (let round = 0; round <= rounds; round++) {
        const id = (await page.evaluate(() => bench.mount("com.bench.crash"))).instanceId;
        const check = await page.evaluate(([i, a]) => bench.call(i, "sql.check", a), [id, args] as const);
        expect(check.integrity).toBe("ok");
        expect(check.broken).toEqual([]);
        expect(check.meta ?? -1).toBe(check.maxTx);
        expect(check.maxTx).toBeGreaterThanOrEqual(flushed);
        if (check.hotJournal) hot++;
        if (round === rounds) {
          console.log(`SQLITE-CRASH ${mode} ${storage}: ${check.txs} transactions after ${rounds} crashes, ${hot} in the middle of a commit`);
          break;
        }
        const start = await page.evaluate(([i, a]) => bench.call(i, "sql.churn", a), [id, args] as const);
        expect(start.committed).toBe(check.maxTx + 1);
        // A different moment each round, some while a commit is on its way to storage.
        await page.waitForTimeout(40 + round * 60);
        const p = await page.evaluate((i) => bench.call(i, "sql.progress"), id);
        expect(p.error).toBeNull();
        flushed = p.flushed;
        if (round % 2 === 0) {
          // The instance goes; the storage engine keeps running and finishes what reached it.
          await page.evaluate((i) => bench.terminate(i), id);
        } else {
          // The tab goes, the storage engine with it, writes cut wherever they were.
          await page.close();
          page = await context.newPage();
          page.on("pageerror", (e) => console.log("pageerror", e.message));
          await openHost(page, storage);
        }
      }
      await context.close();
    });
  }
}
