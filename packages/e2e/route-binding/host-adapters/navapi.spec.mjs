import { test } from "@playwright/test";
// Which engines have the Navigation API, and does preventDefault() on a traverse keep the entry?
test("navigation api", async ({ page, browserName }) => {
  await page.goto("http://localhost:5101/products/1?adapter=navigation");
  await page.waitForFunction(() => window.__lab && window.__lab.adapter);
  const info = await page.evaluate(() => ({ has: "navigation" in window, ua: navigator.userAgent, idx: window.navigation?.currentEntry?.index }));
  await page.evaluate(() => window.__lab.adapter.navigate("/products/2", { replace: false, state: { s: 2 } }));
  await page.evaluate(() => window.__lab.adapter.navigate("/products/3", { replace: false, state: { s: 3 } }));
  await page.evaluate(() => (window.__lab.block = true));
  await page.goBack({ waitUntil: "commit", timeout: 2000 }).catch(() => {});
  await page.waitForTimeout(500);
  const after = await page.evaluate(() => ({ url: location.pathname, idx: window.navigation?.currentEntry?.index, len: history.length }));
  await page.evaluate(() => (window.__lab.block = false));
  await page.evaluate(() => history.back());
  await page.waitForTimeout(500);
  const after2 = await page.evaluate(() => ({ url: location.pathname, idx: window.navigation?.currentEntry?.index }));
  console.log(browserName, JSON.stringify({ info, after, after2 }));
});
