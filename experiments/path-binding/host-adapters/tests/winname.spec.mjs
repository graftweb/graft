import { test } from "@playwright/test";
// Can a script make window.name virtual (an own accessor on the window), so that the browsing context name the
// host set stays untouched when app code writes window.name?
test("virtual window.name", async ({ page, browserName }) => {
  await page.goto("http://localhost:5101/products/1");
  const r = await page.evaluate(async () => {
    const f = document.createElement("iframe");
    f.name = "graft:x\n{\"seed\":1}";
    f.srcdoc = "<script>const d = Object.getOwnPropertyDescriptor(window, 'name'); let ok = false, err = null; try { const real = d; let v = ''; Object.defineProperty(window, 'name', { configurable: true, get: () => v, set: (x) => { v = String(x); } }); ok = true; } catch (e) { err = String(e); } window.name = 'app wrote this'; parent.postMessage({ own: !!d, configurable: d && d.configurable, ok, err, appSees: window.name }, '*');<\/script>";
    const got = new Promise((res) => addEventListener("message", (e) => res(e.data), { once: true }));
    document.body.appendChild(f);
    const m = await got;
    // A new document in the frame reads the browsing context name: did the app's write reach it?
    const loaded = new Promise((res) => f.addEventListener("load", res, { once: true }));
    f.removeAttribute("srcdoc");
    f.contentWindow.location.replace("/other?x");
    await loaded;
    m.nextDocumentSees = f.contentWindow.name;
    // The real browsing context name, seen from outside (same-origin srcdoc frame: read through the frame's window).
    let real = null;
    try { real = Object.getOwnPropertyDescriptor(Window.prototype, "name")?.get?.call(f.contentWindow) ?? null; } catch (e) { real = "prototype getter: " + e; }
    const viaOwn = (() => { const d = Object.getOwnPropertyDescriptor(f.contentWindow, "name"); return d ? "own" : "none"; })();
    return { ...m, realNameAfter: real, viaOwn };
  });
  console.log(browserName, JSON.stringify(r));
});
