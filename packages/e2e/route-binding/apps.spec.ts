// The route binding scenario (scenario.mjs) for every built test app of apps.json, in Playwright's Chromium, Firefox
// and WebKit. Records go to results/<label>-<browser>.jsonl (matrix.mjs turns them into a table).
//
//   RB_HARNESS=graft     the real host and runtime (graft/server.mjs) instead of the lab (lab/server.mjs)
//   RB_OPTIONS='{...}'   graft only: the host page's options (graft/host.ts), such as {"sdk":true}
//   RB_APPS=rr7,vue      some apps only
//   NONAV=1              hide window.navigation in every frame: the shim's path for browsers without it (iOS 26)
//   ABLATE=noseed,...    lab only: turn single shim mechanisms off (noseed, nolength, nogo, nonav)
//   RB_LITE=1            graft only: scenarioLite, script clicks only (as webdriver.mjs --script-clicks for iOS)
//   RB_LABEL=x           the results' label (default: the harness, plus -nonav or -ab-<ablation>)
// Ablated runs only observe; the others also fail on a failed step.
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// @ts-expect-error: plain JavaScript, shared with webdriver.mjs
import { defaultPort, harnessOf, liteStepsOf, scenario, scenarioLite, stepsOf } from "./scenario.mjs";
// @ts-expect-error: plain JavaScript, shared with setup.ts
import { ablate, kind, label, nonav, options } from "./run-options.mjs";

type App = { dir: string; guard?: boolean; hash?: boolean; mpa?: boolean; assignHash?: boolean; form?: boolean; navapi?: boolean; fallback?: string };
type Rec = { step: string; ok: boolean; info?: boolean; [k: string]: unknown };
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const apps: Record<string, App> = JSON.parse(readFileSync(here("./apps.json"), "utf8"));
const only = process.env.RB_APPS?.split(",");
const harness = harnessOf(kind, "http://localhost:" + (process.env[kind === "graft" ? "GRAFT_PORT" : "LAB_PORT"] ?? defaultPort(kind)));
const observe = !!ablate;
const lite = !!process.env.RB_LITE;
mkdirSync(here("./results/"), { recursive: true });

function driver(page: Page) {
  const frame = async () => {
    const el = await page.$("iframe");
    const f = await el?.contentFrame();
    if (!f) throw new Error("no app frame");
    return f;
  };
  const run = (body: string) => "(() => {" + body + "})()";
  const traverse = (p: Promise<unknown>) => p.then(() => undefined, () => undefined);
  return {
    goto: async (url: string) => void (await page.goto(url)),
    url: async () => page.url(),
    top: (body: string) => page.evaluate(run(body)),
    frame: async (body: string) => (await frame()).evaluate(run(body)),
    click: (css: string) => page.frameLocator("iframe").locator(css).click({ timeout: 3000 }),
    // RB_SCRIPT_CLICK=1: a script click, as webdriver.mjs has to do there (no trusted input).
    clickInView: async (css: string) => (process.env.RB_SCRIPT_CLICK ? void (await (await frame()).evaluate((c) => (document.querySelector(c) as HTMLElement).click(), css)) : page.frameLocator("iframe").locator(css).click({ timeout: 3000 })),
    back: () => traverse(page.goBack({ timeout: 5000 })),
    forward: () => traverse(page.goForward({ timeout: 5000 })),
    reload: async () => void (await page.reload()),
  };
}

// Known limitations (docs/design/07 §13), recorded but not failed: without the Navigation API a `location.hash =`
// makes a real entry of the frame, and Firefox's back from it does not reach the app.
const known = [{ nonav: true, browser: "firefox", app: "hash", step: "back from location.hash" }];
const isKnown = (app: string, browser: string, step: string) => known.some((k) => k.nonav === nonav && k.browser === browser && k.app === app && k.step === step);

const names = Object.keys(apps).filter((n) => (!only || only.includes(n)) && existsSync(here("./" + apps[n].dir)));

for (const name of names) {
  test(name, async ({ page, browserName }) => {
    const a = apps[name];
    test.skip(nonav && !!a.navapi, "the app's router needs the Navigation API");
    if (options) await page.addInitScript((v) => { if (location.hostname === "localhost") localStorage.setItem("rb-options", v); }, options);
    if (ablate) await page.addInitScript((v) => { if (location.hostname === "localhost") localStorage.setItem("rb-ablate", v); }, ablate);
    if (nonav) await page.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined, configurable: true }));
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const rec: Rec[] = [];
    let crash = "";
    try {
      await (lite ? scenarioLite : scenario)(driver(page), harness, name, a, rec);
    } catch (e) {
      crash = String((e as Error).message).split("\n")[0];
      rec.push({ step: "crash", ok: false, got: crash });
    }
    // The binding's own account of the run (the graft harness), for a failed one.
    const bad = rec.some((r) => !r.ok && !r.info);
    const diag = bad && kind === "graft" ? await page.evaluate(() => (globalThis as unknown as { rbHost?: { diagnostics(): { bindings: { messages: unknown[] }[] } } }).rbHost?.diagnostics().bindings.map((b) => ({ ...b, messages: b.messages.slice(-60) }))).catch(() => null) : undefined;
    appendFileSync(here("./results/" + label + "-" + browserName + ".jsonl"), JSON.stringify({ app: name, browser: browserName, label, rec, errors: errors.slice(0, 8), ...(diag ? { diag } : {}) }) + "\n");
    if (observe) return;
    const failed = rec.filter((r) => !r.ok && !r.info && !isKnown(name, browserName, r.step)).map((r) => r.step + " " + JSON.stringify({ got: r.got, host: r.host, len: r.len, want: r.want }));
    expect(failed, "failed steps").toEqual([]);
    expect(rec.map((r) => r.step)).toEqual((lite ? liteStepsOf(a) : stepsOf(a, harness)));
  });
}
