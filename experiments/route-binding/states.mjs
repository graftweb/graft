// Collects history.state (and the Navigation API entry state) each router writes, through the bound frame.
import { chromium } from "@playwright/test";
import fs from "node:fs";
const apps = JSON.parse(fs.readFileSync(new URL("./apps.json", import.meta.url)));
const b = await chromium.launch();
const out = {};
for (const name of Object.keys(apps)) {
  const p = await b.newPage();
  try {
    const a = apps[name];
    await p.goto("http://localhost:5100/h/" + name + (a.hash ? "/#" : "") + (a.mpa ? "/b" : "/items/2?tab=x"));
    const f = p.frameLocator("iframe");
    await f.locator("#to-a").click({ timeout: 5000 });
    await new Promise((r) => setTimeout(r, 500));
    out[name] = await p.frames()[1].evaluate(() => ({ state: history.state, navState: window.navigation && navigation.currentEntry ? navigation.currentEntry.getState() : undefined, scrollRestoration: history.scrollRestoration }));
  } catch (e) { out[name] = String(e.message).split("\n")[0]; }
  await p.close();
}
await b.close();
console.log(JSON.stringify(out, (k, v) => (k === "__PRIVATE_NEXTJS_INTERNALS_TREE" ? "[tree]" : v)));
