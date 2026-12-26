// Experiments: joint session history without the shim, and native history.back() from a sandboxed bound frame.
import { chromium, firefox, webkit } from "@playwright/test";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = {};
for (const [en, eng] of Object.entries({ chromium, firefox, webkit })) {
  const b = await eng.launch();
  const r = (out[en] = {});
  // A) no shim: the iframe's pushState adds joint history entries; back/forward move the iframe, not the host URL.
  let page = await b.newPage();
  await page.goto("http://localhost:5100/h/rr7/items/2?noshim");
  const f = () => page.frameLocator("iframe");
  await f().locator("#where").waitFor();
  const l0 = await page.evaluate(() => history.length);
  await f().locator("#to-a").click(); await sleep(200);
  await f().locator("#to-b").click(); await sleep(200);
  r.noShim_lengthAfter2Pushes = (await page.evaluate(() => history.length)) - l0;
  r.noShim_hostUrlAfterPushes = new URL(page.url()).pathname;
  await page.goBack().catch(() => {}); await sleep(400);
  r.noShim_afterBack_app = await f().locator("#where").textContent();
  r.noShim_afterBack_host = new URL(page.url()).pathname;
  await page.close();
  // B) shim on; the frame calls the native History.prototype.back (previous entry belongs to the host).
  page = await b.newPage();
  await page.goto("http://localhost:5100/h/rr7/items/2");
  await page.frameLocator("iframe").locator("#where").waitFor();
  await page.frameLocator("iframe").locator("#to-a").click(); await sleep(300);
  const fr = page.frames()[1];
  await fr.evaluate(() => { try { History.prototype.back.call(history); return "called"; } catch (e) { return String(e); } });
  await sleep(800);
  r.sandboxedNativeBack_hostPath = new URL(page.url()).pathname;
  r.sandboxedNativeBack_app = await page.frameLocator("iframe").locator("#where").textContent();
  r.navigationApiInFrame = await fr.evaluate(() => typeof window.navigation);
  r.frameHistoryLength = await fr.evaluate(() => [history.length, History.prototype.__lookupGetter__("length").call(history)]);
  r.topHistoryLength = await page.evaluate(() => history.length);
  await page.close();
  await b.close();
}
console.log(JSON.stringify(out, null, 1));
