import { expect, test, type Page } from "@playwright/test";

type Api = Window["graftStorage"];
declare global {
  interface Window {
    graftStorage: any;
  }
}

async function open(page: Page, mode: "page" | "worker", backend = "auto") {
  await page.goto("/storage.html");
  await expect(page).toHaveTitle("storage ready");
  return page.evaluate(([m, b]) => window.graftStorage.start(m, b), [mode, backend] as const) as ReturnType<Api["start"]>;
}

test.beforeEach(async ({ page }) => {
  page.on("pageerror", (e) => console.log("pageerror", e.message));
});

test("on the page: IndexedDB backend, files persist across reloads", async ({ page }) => {
  const info = await open(page, "page");
  expect(info.kind).toBe("idb");
  await page.evaluate(() => window.graftStorage.writeText("e2e.page", "notes/a.txt", "hello"));
  expect(await page.evaluate(() => window.graftStorage.list("e2e.page", "notes"))).toEqual(["a.txt"]);
  await open(page, "page");
  expect(await page.evaluate(() => window.graftStorage.readText("e2e.page", "notes/a.txt"))).toBe("hello");
});

test("in the storage worker: OPFS contents, streams, blobs and random access", async ({ page, browserName }) => {
  const info = await open(page, "worker");
  expect(info.degraded).toBeNull();
  // Playwright's WebKit refuses OPFS in its ephemeral contexts: the worker then keeps contents in IndexedDB.
  if (browserName === "webkit") expect(["web-object", "idb"]).toContain(info.kind);
  else expect(info.kind).toBe("web-object");
  console.log(browserName, "worker backend", info.kind);
  const big = await page.evaluate(() => window.graftStorage.big("e2e.worker", 16));
  console.log(browserName, "16 MiB write/read ms", big.writeMs, big.readMs);
  expect(big.ok).toBe(true);
  expect(big.blobOk).toBe(true);
  const ra = await page.evaluate(() => window.graftStorage.randomAccess("e2e.worker"));
  expect(ra).toEqual({ a: "header", b: "page2", size: 4101, again: "page2" });
  await open(page, "worker");
  expect((await page.evaluate(() => window.graftStorage.estimate("e2e.worker"))).domainUsage).toBeGreaterThan(16 << 20);
});

test("two tabs: changes reach the other tab, one rw handle per file", async ({ page, context }) => {
  await open(page, "worker");
  const other = await context.newPage();
  await open(other, "worker");
  await page.evaluate(() => window.graftStorage.writeText("e2e.watch", "from-a.txt", "A"));
  expect(await other.evaluate(() => window.graftStorage.readText("e2e.watch", "from-a.txt"))).toBe("A");
  await expect.poll(() => other.evaluate(() => window.graftStorage.changes()), { timeout: 5000 }).toContain("create from-a.txt");
  await page.evaluate(() => window.graftStorage.holdRw("e2e.watch", "locked.bin"));
  expect(await other.evaluate(() => window.graftStorage.tryOpenRw("e2e.watch", "locked.bin"))).toEqual({ ok: false, code: "E_STORAGE_BUSY" });
  await page.evaluate(() => window.graftStorage.releaseRw());
  expect((await other.evaluate(() => window.graftStorage.tryOpenRw("e2e.watch", "locked.bin"))).ok).toBe(true);
});
