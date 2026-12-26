#!/usr/bin/env node
// Graft's core end-to-end scenarios and storage benchmarks in real Safari, through safaridriver (W3C WebDriver over
// HTTP, no dependencies): loading (cold, direct, self-healing), storage (OPFS, quota, two tabs), SQLite (including
// crash injection) and the storage benchmarks. Results are written as JSON to packages/e2e/safari/results/.
//
//   npm install && npm run build                  once: the runtime origin's site and sqlite3.wasm
//   node packages/e2e/safari/run.mjs              every group
//   node packages/e2e/safari/run.mjs --only third-party,loading --label block-all-cookies
//
// Options: --only <groups> (env, loading, storage, sqlite, bench, third-party, itp), --label <name> (results file name),
// --driver <url> (a safaridriver already running; by default the script starts /usr/bin/safaridriver itself),
// --port <n> (first of the ports the test servers use, default 4460). See README.md for the manual settings.
// To try the script with another browser's W3C driver: --driver-cmd <path> --capabilities '<alwaysMatch JSON>'.
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf("--" + name);
  return i < 0 ? def : argv[i + 1];
};
const GROUPS = ["env", "loading", "storage", "sqlite", "bench", "third-party", "itp"];
const only = (opt("only", GROUPS.join(",")) || "").split(",").filter(Boolean);
for (const g of only) if (!GROUPS.includes(g)) throw new Error("unknown group " + g + "; groups: " + GROUPS.join(", "));
const label = opt("label", "default");
let nextPort = Number(opt("port", "4460"));
// Every run uses new app ids (so new runtime origins) and new file names: Safari keeps website data between runs.
const run = Date.now().toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

// ---------------------------------------------------------------- processes

const children = [];
process.on("exit", () => {
  for (const c of children) c.kill();
});
process.on("SIGINT", () => process.exit(130));

async function waitFor(url, ms) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      await fetch(url);
      return;
    } catch (e) {
      if (Date.now() > end) throw new Error("nothing answers at " + url + ": " + e.message);
      await sleep(200);
    }
  }
}

/** A test server (packages/e2e/server.mjs) on a port of its own: its host origin gets a storage of its own. */
async function server() {
  const port = nextPort++;
  const c = spawn(process.execPath, [here("../server.mjs")], { env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "ignore", "inherit"] });
  children.push(c);
  await waitFor("http://localhost:" + port + "/storage.html", 30000);
  return "http://localhost:" + port;
}

async function driver() {
  const given = opt("driver", null);
  if (given) return given.replace(/\/$/, "");
  const port = 4444 + Math.floor(Math.random() * 500);
  const cmd = opt("driver-cmd", "/usr/bin/safaridriver");
  const c = spawn(cmd, cmd.endsWith("safaridriver") ? ["-p", String(port)] : ["--port=" + port], { stdio: ["ignore", "ignore", "inherit"] });
  children.push(c);
  const url = "http://localhost:" + port;
  await waitFor(url + "/status", 10000);
  return url;
}

// ---------------------------------------------------------------- WebDriver

const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";

class Session {
  constructor(base, id, caps) {
    this.base = base;
    this.id = id;
    this.caps = caps;
  }
  static async create(base) {
    const r = await fetch(base + "/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capabilities: { alwaysMatch: JSON.parse(opt("capabilities", '{"browserName":"safari"}')) } }) });
    const j = await r.json();
    if (!r.ok) throw new Error("safaridriver: " + JSON.stringify(j.value ?? j) + " (enable it once with: safaridriver --enable, and Safari > Develop > Allow Remote Automation)");
    const s = new Session(base, j.value.sessionId, j.value.capabilities);
    await s.cmd("POST", "/timeouts", { script: 600000, pageLoad: 60000, implicit: 0 });
    return s;
  }
  async cmd(method, path, body) {
    const r = await fetch(this.base + "/session/" + this.id + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error((j.value && (j.value.error + ": " + j.value.message)) || "HTTP " + r.status);
      e.webdriver = j.value && j.value.error;
      throw e;
    }
    return j.value;
  }
  go(url) {
    return this.cmd("POST", "/url", { url });
  }
  /** Runs fn(...args) in the current frame and waits for its promise; rejections carry the error's code. */
  async exec(fn, ...args) {
    const script =
      "var done = arguments[arguments.length - 1]; var args = Array.prototype.slice.call(arguments, 0, -1);" +
      "Promise.resolve().then(function () { return (" + fn + ").apply(null, args); }).then(" +
      "function (v) { done({ ok: true, v: v === undefined ? null : v }); }," +
      "function (e) { done({ ok: false, e: String((e && e.message) || e), code: (e && e.code) || null }); });";
    const r = await this.cmd("POST", "/execute/async", { script, args });
    if (!r || !r.ok) {
      const e = new Error((r && r.code ? r.code + ": " : "") + (r ? r.e : "no result"));
      e.code = r && r.code;
      throw e;
    }
    return r.v;
  }
  /** A synchronous script body (for what must not wait, such as a reload). */
  sync(body, ...args) {
    return this.cmd("POST", "/execute/sync", { script: body, args });
  }
  async find(css) {
    const v = await this.cmd("POST", "/element", { using: "css selector", value: css });
    return v[ELEMENT];
  }
  click(el) {
    return this.cmd("POST", "/element/" + el + "/click", {});
  }
  frame(el) {
    return this.cmd("POST", "/frame", { id: el === null ? null : { [ELEMENT]: el } });
  }
  title() {
    return this.cmd("GET", "/title");
  }
  handle() {
    return this.cmd("GET", "/window");
  }
  handles() {
    return this.cmd("GET", "/window/handles");
  }
  switchTo(h) {
    return this.cmd("POST", "/window", { handle: h });
  }
  async newTab() {
    const v = await this.cmd("POST", "/window/new", { type: "tab" });
    return v.handle;
  }
  closeWindow() {
    return this.cmd("DELETE", "/window");
  }
  end() {
    return fetch(this.base + "/session/" + this.id, { method: "DELETE" }).catch(() => undefined);
  }
  /** Waits for the page's title (the test pages set it when they are ready). */
  async ready(title, ms = 30000) {
    const end = Date.now() + ms;
    for (;;) {
      const t = await this.title().catch(() => "");
      if (t === title) return;
      if (Date.now() > end) {
        // Importing a module whose evaluation failed throws that failure again: the page's own error.
        const why = await this.exec(async () => {
          const m = document.querySelector("script[type=module]");
          if (!m) return "no module script";
          try {
            await import(m.src);
            return "its script ran";
          } catch (e) {
            return e.name + ": " + e.message;
          }
        }).catch((e) => "unknown (" + e.message + ")");
        throw new Error("page not ready: title " + JSON.stringify(t) + "; " + why);
      }
      await sleep(100);
    }
  }
  /** Runs fn in the frame with this element id, then comes back to the top document. */
  async inFrame(id, fn, ...args) {
    await this.frame(null);
    const el = await this.find("#" + id);
    await this.frame(el);
    try {
      return await this.exec(fn, ...args);
    } finally {
      await this.frame(null);
    }
  }
}

// ---------------------------------------------------------------- results

const results = [];
let current = "";
async function step(name, fn) {
  const t = Date.now();
  const entry = { group: current, name, ok: false, ms: 0 };
  try {
    entry.data = await fn();
    entry.ok = true;
  } catch (e) {
    entry.error = String((e && e.message) || e);
  }
  entry.ms = Date.now() - t;
  results.push(entry);
  log((entry.ok ? "  ok   " : "  FAIL ") + current + " / " + name + " (" + entry.ms + " ms)" + (entry.ok ? "" : ": " + entry.error));
  if (entry.ok && entry.data !== undefined) log("       " + JSON.stringify(entry.data).slice(0, 400));
  return entry;
}
function check(cond, what, data) {
  if (!cond) throw new Error("expected " + what + (data === undefined ? "" : ", got " + JSON.stringify(data)));
}

// ---------------------------------------------------------------- the groups

const app = (id, version, extra = {}, manifest = {}) => ({
  "graft.json": JSON.stringify({ graft: 1, id, version, ...manifest }),
  "index.html": '<!doctype html><meta charset="utf-8"><title>' + id + '</title><h1 id="v">' + version + '</h1><script src="/app.js"></script>',
  "app.js": "document.body.dataset.path = location.pathname + location.search;",
  ...extra,
});

/** The app's version heading once its page has run in the frame #id (null: not within ms). */
async function appVersion(s, id, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await s.inFrame(id, () => (document.body && document.body.dataset.path ? (document.querySelector("#v") || {}).textContent || null : null)).catch((e) => (process.env.GRAFT_SAFARI_TRACE && log("       appVersion: " + e.message), null));
    if (v) return v;
    await sleep(50);
  }
  return null;
}

const groups = {
  async env(s) {
    const base = await server();
    await step("browser", async () => ({ browser: s.caps.browserName, version: s.caps.browserVersion, platform: s.caps.platformName, os: os.platform() + " " + os.release(), arch: os.arch() }));
    await s.go(base + "/storage.html");
    await s.ready("storage ready");
    await step("host page", () =>
      s.exec(async () => {
        const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null;
        let opfs = "absent";
        try {
          if (navigator.storage && navigator.storage.getDirectory) {
            const d = await navigator.storage.getDirectory();
            const h = await d.getFileHandle("graft-probe", { create: true });
            await d.removeEntry("graft-probe");
            opfs = h ? "ok" : "absent";
          }
        } catch (e) {
          opfs = "refused: " + e.name;
        }
        return {
          userAgent: navigator.userAgent,
          secure: isSecureContext,
          quotaMiB: est && est.quota ? Math.round(est.quota / 1048576) : null,
          usageMiB: est && est.usage !== undefined ? Math.round(est.usage / 1048576) : null,
          persisted: navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : null,
          opfsOnPage: opfs,
          serviceWorker: "serviceWorker" in navigator,
          locks: "locks" in navigator,
          broadcastChannel: typeof BroadcastChannel === "function",
          compression: typeof CompressionStream === "function",
          deviceMemory: navigator.deviceMemory ?? null,
        };
      }),
    );
    await step("website data across WebDriver sessions", async () => {
      if (sessionProbe && sessionProbe.error) throw new Error(sessionProbe.error);
      return sessionProbe;
    });
    await step("a *.localhost runtime origin resolves", async () => {
      await s.go("http://probe" + run + ".localhost:" + new URL(base).port + "/__graft/env.json");
      const r = await s.sync("return { host: location.hostname, secure: isSecureContext, text: document.body ? document.body.textContent.slice(0, 80) : '' };");
      check(r.host.endsWith(".localhost"), "the page at a .localhost name", r);
      return r;
    });
  },

  async loading(s) {
    const base = await server();
    const open = async () => {
      await s.go(base + "/");
      await s.ready("ready");
    };
    await open();
    const id = (n) => "com.safari." + n + "." + run;
    const install = (files) => s.exec((f) => graftTest.install(f), files);
    const mount = (appId, o = {}) => s.exec((a, x) => graftTest.mount(a, x), appId, o);

    await step("cold load: loader, service worker, then the app at its route", async () => {
      await install(app(id("cold"), "1.0.0"));
      const t = Date.now();
      const info = await mount(id("cold"), { route: "/orders/42?tab=2" });
      check(!info.direct, "a cold start through the loader", info);
      const v = await appVersion(s, info.instanceId);
      const ms = Date.now() - t;
      check(v === "1.0.0", "version 1.0.0", v);
      const r = await s.inFrame(info.instanceId, async () => {
        const res = await fetch("/app.js");
        const html = await fetch("/");
        const env = await (await fetch("/__graft/env.json")).json();
        const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate().catch((e) => ({ error: e.name })) : null;
        return {
          controlled: !!navigator.serviceWorker.controller,
          type: res.headers.get("content-type"),
          csp: html.headers.get("content-security-policy"),
          appId: env.appId,
          path: document.body.dataset.path,
          // A third-party frame: Safari may give it less storage than the host's first-party context.
          frameQuotaMiB: est && est.quota ? Math.round(est.quota / 1048576) : est,
          cookie: (() => {
            document.cookie = "graft=1; SameSite=None; Secure";
            return document.cookie.includes("graft=1");
          })(),
        };
      });
      check(r.controlled, "a page its service worker controls", r);
      check(r.path === "/orders/42?tab=2", "the route", r);
      const st = await s.exec(() => graftTest.state());
      check(st.errors.length === 0, "no loader errors", st.errors);
      return { ...r, msToVisible: ms };
    });

    await step("warm start opens the app directly", async () => {
      const t = Date.now();
      const b = await mount(id("cold"), { route: "/x" });
      check(b.direct, "a direct start", b);
      const v = await appVersion(s, b.instanceId);
      check(v === "1.0.0", "version 1.0.0", v);
      return { msToVisible: Date.now() - t };
    });

    await step("routing: SPA fallback, static 404, range requests", async () => {
      await install(app(id("routes"), "1.0.0", { "docs/index.html": "docs", "404.html": "custom 404", "about.html": "about", "big.txt": "0123456789".repeat(10000) }));
      const m = await mount(id("routes"));
      check((await appVersion(s, m.instanceId)) === "1.0.0", "the app");
      const r = await s.inFrame(m.instanceId, async () => {
        const get = async (p, init) => {
          const x = await fetch(p, init);
          return [x.status, (await x.text()).slice(0, 20), new URL(x.url).pathname];
        };
        const range = await fetch("/big.txt", { headers: { range: "bytes=10-19" } });
        return { about: await get("/about"), docs: await get("/docs"), missing: await get("/missing.js"), range: [range.status, range.headers.get("content-range"), await range.text()] };
      });
      check(JSON.stringify(r.about) === JSON.stringify([200, "about", "/about"]), "/about", r.about);
      check(r.docs[0] === 200 && r.docs[2] === "/docs/", "/docs → /docs/", r.docs);
      check(r.missing[0] === 404 && r.missing[1] === "custom 404", "the custom 404", r.missing);
      check(r.range[0] === 206 && r.range[2] === "0123456789", "a 206 range", r.range);
      return r;
    });

    for (const [name, clearCaches] of [["self-heals after its caches and service worker are gone", true], ["self-heals after its service worker is gone and its caches stay", false]]) {
      await step(name, async () => {
        const a = id(clearCaches ? "heal" : "rereg");
        await install(app(a, "1.0.0"));
        const m = await mount(a, { route: "/deep/link" });
        check((await appVersion(s, m.instanceId)) === "1.0.0", "the app");
        await s.inFrame(
          m.instanceId,
          async (c) => {
            if (c) for (const k of await caches.keys()) await caches.delete(k);
            for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
            document.body.dataset.path = "";
          },
          clearCaches,
        );
        await s.frame(null);
        await s.frame(await s.find("#" + m.instanceId));
        await s.sync("setTimeout(function () { location.reload(); }, 0); return true;");
        await s.frame(null);
        await sleep(300);
        const t = Date.now();
        const v = await appVersion(s, m.instanceId, 20000);
        if (v !== "1.0.0") {
          // What the frame shows instead, and what the host heard from its loader.
          const frame = await s.inFrame(m.instanceId, () => ({ href: location.href, title: document.title, text: document.body ? document.body.innerText.slice(0, 300) : null })).catch((e) => e.message);
          const st = await s.exec(() => graftTest.state()).catch((e) => e.message);
          throw new Error("expected the app back, got " + JSON.stringify(v) + "; frame: " + JSON.stringify(frame) + "; loader errors: " + JSON.stringify(st && st.errors));
        }
        const path = await s.inFrame(m.instanceId, () => location.pathname);
        check(path === "/deep/link", "the same route", path);
        return { msToBack: Date.now() - t };
      });
    }

    await step("an instance keeps its version while a newer one is current", async () => {
      const a = id("ver");
      await install(app(a, "1.0.0", { "old.js": "old" }));
      const one = await mount(a);
      check((await appVersion(s, one.instanceId)) === "1.0.0", "1.0.0");
      await install(app(a, "2.0.0", { "new.js": "new" }));
      const two = await mount(a);
      check((await appVersion(s, two.instanceId)) === "2.0.0", "2.0.0");
      const st = (i, p) => s.inFrame(i, async (x) => (await fetch(x)).status, p);
      const r = [await st(one.instanceId, "/old.js"), await st(two.instanceId, "/old.js"), await st(two.instanceId, "/new.js")];
      check(JSON.stringify(r) === "[200,404,200]", "old.js in 1.0.0 only, new.js in 2.0.0", r);
      return r;
    });

    await step("apps run on separate origins and cannot reach each other", async () => {
      await install(app(id("one"), "1.0.0"));
      await install(app(id("two"), "1.0.0"));
      const one = await mount(id("one"));
      const two = await mount(id("two"));
      check((await appVersion(s, one.instanceId)) && (await appVersion(s, two.instanceId)), "both apps");
      const reach = await s.inFrame(one.instanceId, () => {
        try {
          return String(window.parent.frames[window.parent.frames.length - 1].document.title);
        } catch (e) {
          return "blocked: " + e.name;
        }
      });
      check(reach.startsWith("blocked"), "the other app out of reach", reach);
      return { reach };
    });
  },

  async storage(s) {
    const base = await server();
    const open = async (mode) => {
      await s.go(base + "/storage.html");
      await s.ready("storage ready");
      return s.exec((m) => window.graftStorage.start(m, "auto"), mode);
    };
    const ns = "e2e.safari." + run;
    await step("on the page: backend, files persist across reloads", async () => {
      const info = await open("page");
      await s.exec((a) => window.graftStorage.writeText(a, "notes/a.txt", "hello"), ns + ".page");
      await open("page");
      const t = await s.exec((a) => window.graftStorage.readText(a, "notes/a.txt"), ns + ".page");
      check(t === "hello", "the text back", t);
      return info;
    });
    // A host origin of its own: a storage keeps the backend it was first opened with.
    const wbase = await server();
    const wopen = async () => {
      await s.go(wbase + "/storage.html");
      await s.ready("storage ready");
      return s.exec(() => window.graftStorage.start("worker", "auto"));
    };
    await step("in the storage worker: backend (OPFS or not), 16 MiB, random access, usage", async () => {
      const info = await wopen();
      const big = await s.exec((a) => window.graftStorage.big(a, 16), ns + ".worker");
      check(big.ok && big.blobOk, "16 MiB back intact", big);
      const ra = await s.exec((a) => window.graftStorage.randomAccess(a), ns + ".worker");
      check(ra.a === "header" && ra.b === "page2" && ra.size === 4101 && ra.again === "page2", "random access", ra);
      await wopen();
      const est = await s.exec((a) => window.graftStorage.estimate(a), ns + ".worker");
      const quota = await s.exec(async () => {
        const e = await navigator.storage.estimate();
        return { quotaMiB: Math.round(e.quota / 1048576), usageMiB: Math.round(e.usage / 1048576) };
      });
      return { ...info, big, estimate: est, origin: quota };
    });
    await step("two tabs: changes reach the other tab, one rw handle per file, readers", async () => {
      const first = await s.handle();
      await wopen();
      const second = await s.newTab();
      await s.switchTo(second);
      await wopen();
      const inTab = async (h, fn, ...a) => {
        await s.switchTo(h);
        return s.exec(fn, ...a);
      };
      const out = {};
      await inTab(first, () => window.graftStorage.writeText("e2e.watch", "from-a.txt", "A"));
      out.readOther = await inTab(second, () => window.graftStorage.readText("e2e.watch", "from-a.txt"));
      let changes = [];
      for (let i = 0; i < 50 && !changes.includes("create from-a.txt") && !changes.includes("modify from-a.txt"); i++) {
        await sleep(100);
        changes = await inTab(second, () => window.graftStorage.changes());
      }
      out.changeSeen = changes.includes("create from-a.txt") || changes.includes("modify from-a.txt");
      await inTab(first, () => window.graftStorage.holdRw("e2e.watch", "locked.bin"));
      out.secondRw = await inTab(second, () => window.graftStorage.tryOpenRw("e2e.watch", "locked.bin"));
      await inTab(first, () => window.graftStorage.writeHeld("AFTER!"));
      out.readWhileHeld = await inTab(second, () => window.graftStorage.readBoth("e2e.watch", "locked.bin"));
      await inTab(first, () => window.graftStorage.releaseRw());
      out.rwAfterRelease = await inTab(second, () => window.graftStorage.tryOpenRw("e2e.watch", "locked.bin"));
      await s.switchTo(second);
      await s.closeWindow();
      await s.switchTo(first);
      check(out.readOther === "A", "the other tab reads the file", out);
      check(out.changeSeen, "the change reported in the other tab", out);
      check(out.secondRw.ok === false && out.secondRw.code === "E_STORAGE_BUSY", "E_STORAGE_BUSY while held", out);
      check(out.rwAfterRelease.ok === true, "rw after release", out);
      return out;
    });
  },

  async sqlite(s) {
    const base = await server();
    const open = async () => {
      await s.go(base + "/bench.html?storage=worker");
      await s.ready("bench ready");
    };
    await open();
    const appId = "com.safari.sql." + run;
    await s.exec((a) => bench.installSqlite(a), appId);
    const mount = async () => (await s.exec((a) => bench.mount(a), appId)).instanceId;
    const call = (i, m, a) => s.exec((x, y, z) => bench.call(x, y, z), i, m, a);
    const names = { whole: "app-" + run + ".db", pages: "pages-" + run + ".db" };
    let fills = {};
    await step("create a table, insert 10 000 rows (whole and page writes)", async () => {
      const i = await mount();
      fills = { whole: await call(i, "sql.fill", { rows: 10000, name: names.whole }), pages: await call(i, "sql.fill", { rows: 10000, name: names.pages, snapshotBytes: 0 }) };
      check(fills.whole.bytes > 100000 && fills.pages.bytes === fills.whole.bytes, "two databases of the same size", fills);
      return fills;
    });
    await step("reload the page, query", async () => {
      await open();
      const i = await mount();
      const q = { whole: await call(i, "sql.query", { name: names.whole }), pages: await call(i, "sql.query", { name: names.pages, snapshotBytes: 0 }) };
      for (const k of ["whole", "pages"]) check(q[k].count === 10000 && q[k].sum === 495100 && q[k].top === "item 98", k + ": 10 000 rows back", q[k]);
      return q;
    });
    for (const [mode, snapshotBytes] of [["whole", undefined], ["pages", 0]]) {
      await step("crash injection, " + mode + " writes: terminate the instance and close the tab while committing", async () => {
        const args = { name: "crash-" + mode + "-" + run + ".db", ...(snapshotBytes === undefined ? {} : { snapshotBytes }) };
        let flushed = -1;
        let hot = 0;
        const rounds = 4;
        let last = null;
        for (let round = 0; round <= rounds; round++) {
          const i = await mount();
          const c = await call(i, "sql.check", args);
          check(c.integrity === "ok" && c.broken.length === 0 && (c.meta ?? -1) === c.maxTx && c.maxTx >= flushed, "a consistent database after crash " + round, { c, flushed });
          if (c.hotJournal) hot++;
          last = c;
          if (round === rounds) break;
          await call(i, "sql.churn", args);
          await sleep(40 + round * 60);
          const p = await call(i, "sql.progress");
          check(p.error === null, "commits without errors", p);
          flushed = p.flushed;
          if (round % 2 === 0) await s.exec((x) => bench.terminate(x), i);
          else {
            // Closing the last window would end the session: open the next tab first.
            const next = await s.newTab();
            await s.closeWindow();
            await s.switchTo(next);
            await open();
          }
        }
        return { transactions: last.txs, crashes: rounds, midCommit: hot };
      });
    }
  },

  async bench(s) {
    for (const mode of ["page", "worker"]) {
      // A host origin each: a storage keeps the backend it was first opened with.
      const base = await server();
      await s.go(base + "/bench.html?storage=" + mode);
      await s.ready("bench ready");
      const appId = "com.safari.bench." + mode + "." + run;
      await s.exec((a) => bench.install(a), appId);
      await step("startup: cold, second instance, warm after terminate (" + mode + ")", async () => {
        const cold = await s.exec((a) => bench.mount(a), appId);
        const second = await s.exec((a) => bench.mount(a), appId);
        await s.exec(() => bench.terminateAll());
        const warm = await s.exec((a) => bench.mount(a), appId);
        await s.exec(() => bench.terminateAll());
        const pick = (x) => ({ ms: x.ms, ...x.timings });
        return { cold: pick(cold), second: pick(second), warm: pick(warm) };
      });
      await step("storage benchmark: 3000 × 1 KiB files and 100 MiB (" + mode + ")", async () => {
        const id = (await s.exec((a) => bench.mount(a), appId)).instanceId;
        const info = await s.exec(() => bench.storageInfo());
        const small = await s.exec((i) => bench.call(i, "bench.storageSmall", 3000, 1024), id);
        const large = await s.exec((i) => bench.call(i, "bench.storageLarge", 100), id);
        return { backend: info && info.kind, small, large };
      });
    }
  },

  // Safari clears a site's script-writable storage after 7 days of use without an interaction with it (ITP); WebDriver
  // sessions keep no website data, so the clearing is simulated: the page deletes its IndexedDB, OPFS, caches and
  // service workers, and localStorage too unless the step keeps it (eviction under storage pressure keeps it).
  async itp(s) {
    const base = await server();
    const open = async () => {
      await s.go(base + "/storage.html");
      await s.ready("storage ready");
      return s.exec(() => window.graftStorage.start("page", "auto"));
    };
    const ns = "e2e.safari.itp." + run;
    for (const [name, keep] of [["evicted, localStorage kept: reported as lost", true], ["cleared as the 7-day cap does, localStorage too: not reported", false]]) {
      await step(name, async () => {
        await open();
        await s.exec((a) => window.graftStorage.writeText(a, "notes/a.txt", "hello"), ns);
        await open();
        await s.go(base + "/storage.html");
        await s.ready("storage ready");
        const cleared = await s.exec((k) => window.graftStorage.clearSiteData(k), keep);
        await open();
        const read = await s.exec((a) => window.graftStorage.readText(a, "notes/a.txt").then(() => "found", (e) => e.code), ns);
        const lost = await s.exec(() => window.graftStorage.lost());
        check(read === "E_STORAGE_NOT_FOUND", "the file gone", read);
        check(lost.length === (keep ? 1 : 0), keep ? "one lost report" : "no lost report", lost);
        return { cleared, lost };
      });
    }
  },

  async "third-party"(s) {
    const base = await server();
    await s.go(base + "/full?tabMode=all");
    await s.ready("ready");
    const APP = "com.safari.tp." + run;
    const files = {
      "graft.json": JSON.stringify({ graft: 1, id: APP, version: "1.0.0" }),
      "index.html":
        '<!doctype html><meta charset="utf-8"><title>tp</title><script type="module">import { connect } from "/__graft/sdk/app.js";\n' +
        "const app = await connect();\n" +
        "app.expose('tp.cookie', () => { document.cookie = 'tp=1; SameSite=None; Secure'; return document.cookie.includes('tp=1'); }, { allow: 'host' });\n" +
        "app.expose('tp.where', () => (window.parent !== window ? 'frame' : 'tab'), { allow: 'host' });\n" +
        "app.expose('tp.storage', async () => { const o = {}; try { localStorage.setItem('x', '1'); o.localStorage = 'ok'; } catch (e) { o.localStorage = e.name; } try { await caches.open('x'); o.caches = 'ok'; } catch (e) { o.caches = e.name; } try { const e = await navigator.storage.estimate(); o.quotaMiB = Math.round(e.quota / 1048576); } catch (e) { o.quotaMiB = e.name; } o.serviceWorker = !!navigator.serviceWorker && !!navigator.serviceWorker.controller; return o; }, { allow: 'host' });\n" +
        "app.ready();</script>",
    };
    await s.exec((f) => fullTest.install(f), files);
    await step("checkRuntime", () => s.exec(() => fullTest.checkRuntime()));
    await step("an app in a frame", async () => {
      const m = await s.exec((a) => fullTest.tryMount(a), APP);
      if (m.state !== "ready") return { mount: m };
      return { mount: m, cookie: await s.exec((i) => fullTest.call(i, "tp.cookie"), m.id), storage: await s.exec((i) => fullTest.call(i, "tp.storage"), m.id) };
    });
    await step("an app in a tab (host.openTab from a click)", async () => {
      const before = await s.handles();
      await s.exec((a) => {
        fullTest.armTab(a);
        window.__tabClicked = false;
        document.querySelector("#open-tab").addEventListener("click", () => (window.__tabClicked = true));
      }, APP);
      await s.click(await s.find("#open-tab"));
      let r = null;
      for (let i = 0; i < 100 && !r; i++) {
        await sleep(100);
        r = await s.exec(() => (fullTest.tab() ? fullTest.tab() : null));
      }
      // safaridriver's clicks on the iOS Simulator reach no page when the Simulator app is not running.
      if (!r && !(await s.exec(() => window.__tabClicked))) throw new Error("the click never reached the page (WebDriver on the iOS Simulator without the Simulator app?)");
      check(r, "host.openTab settled");
      const out = { tab: r };
      if (r.state === "ready") {
        out.where = await s.exec((i) => fullTest.call(i, "tp.where"), r.id);
        out.cookie = await s.exec((i) => fullTest.call(i, "tp.cookie"), r.id);
        out.storage = await s.exec((i) => fullTest.call(i, "tp.storage"), r.id);
        await s.exec((i) => fullTest.terminate(i), r.id);
      }
      // Close what is left of the tab.
      const me = await s.handle();
      for (const h of await s.handles()) {
        if (before.includes(h)) continue;
        await s.switchTo(h);
        await s.closeWindow().catch(() => undefined);
      }
      await s.switchTo(me);
      return out;
    });
  },
};

// ---------------------------------------------------------------- main

const started = new Date().toISOString();
const base = await driver();
let sessionProbe = null;
if (only.includes("env")) {
  // Whether Safari keeps website data from one automation session to the next (it may run them apart from the
  // user's data): a value written in one session, read in the next.
  // With "Block all cookies", the page itself may not touch storage: then that is the result.
  const probeBase = await server();
  const write = async (k) => {
    const a = await Session.create(base);
    try {
      await a.go(probeBase + "/storage.html");
      await a.ready("storage ready");
      return await a.exec((x) => (x === null ? localStorage.getItem("graft-session-probe") : localStorage.setItem("graft-session-probe", x)), k);
    } finally {
      await a.end();
    }
  };
  try {
    await write(run);
    sessionProbe = { keptAcrossSessions: (await write(null)) === run };
  } catch (e) {
    sessionProbe = { error: String((e && e.message) || e) };
  }
}
const s = await Session.create(base);
log(s.caps.browserName + " " + s.caps.browserVersion + " on " + os.platform() + " " + os.release() + "; run " + run + "; groups: " + only.join(", "));
try {
  for (const g of only) {
    current = g;
    log(g + ":");
    try {
      await groups[g](s);
    } catch (e) {
      await step("(group)", () => {
        throw e;
      });
    }
  }
} finally {
  await s.end();
}
const out = { label, run, started, finished: new Date().toISOString(), browser: s.caps.browserName + " " + s.caps.browserVersion, os: os.platform() + " " + os.release(), arch: os.arch(), results };
const dir = here("./results/");
await mkdir(dir, { recursive: true });
const file = dir + label + ".json";
await writeFile(file, JSON.stringify(out, null, 2) + "\n");
const failed = results.filter((r) => !r.ok);
log("\n" + (results.length - failed.length) + " passed, " + failed.length + " failed; results in " + file);
process.exit(failed.length ? 1 : 0);
