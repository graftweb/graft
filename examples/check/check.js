// The browser check (examples/README.md): runtime, communication and storage probes in this browser,
// as a table and as JSON to send back. Each probe records ok (true/false, null when it does not apply),
// a value and how long it took.
import { createHost } from "@graftweb/host";

const $ = (id) => document.getElementById(id);
const q = new URLSearchParams(location.search);
// The public runtime origin on the demo site; {app}.<this host> locally (packages/e2e/server.mjs).
const runtime = q.get("runtime") ?? location.protocol + "//{app}." + location.host;
$("runtime").textContent = runtime;

const results = [];
const report = {
  version: 1,
  at: new Date().toISOString(),
  page: location.href,
  runtime,
  env: {
    userAgent: navigator.userAgent,
    platform: navigator.userAgentData?.platform ?? navigator.platform,
    languages: navigator.languages,
    secureContext: isSecureContext,
    crossOriginIsolated: globalThis.crossOriginIsolated ?? false,
    deviceMemory: navigator.deviceMemory ?? null,
    hardwareConcurrency: navigator.hardwareConcurrency ?? null,
    standalone: matchMedia("(display-mode: standalone)").matches || navigator.standalone === true,
  },
  results,
};
globalThis.graftCheck = report;

function row(r) {
  const tr = document.createElement("tr");
  const cls = r.ok === true ? "ok" : r.ok === false ? "fail" : "skip";
  const cells = [r.group, r.name, r.ok === true ? "ok" : r.ok === false ? "FAIL" : "—", r.error ?? (r.value === undefined ? "" : JSON.stringify(r.value)), r.ms ?? ""];
  cells.forEach((c, i) => {
    const td = document.createElement("td");
    td.textContent = String(c);
    if (i === 2) td.className = cls;
    if (i === 3) td.className = "v";
    tr.append(td);
  });
  $("rows").append(tr);
}

const timeout = (ms, what) => new Promise((_, reject) => setTimeout(() => reject(new Error(what + ": no answer in " + ms + " ms")), ms));

/** Runs one probe: fn returns a value (ok), { ok, value } or throws (fail). */
async function probe(group, name, fn, ms = 20_000) {
  const t = performance.now();
  const r = { group, name };
  try {
    const v = await Promise.race([fn(), timeout(ms, name)]);
    if (v && typeof v === "object" && "ok" in v && "value" in v) Object.assign(r, v);
    else Object.assign(r, { ok: true, value: v });
  } catch (e) {
    Object.assign(r, { ok: false, error: (e && (e.code ? e.code + ": " : "") + (e.message ?? String(e))) || String(e) });
  }
  r.ms = Math.round((performance.now() - t) * 10) / 10;
  results.push(r);
  row(r);
  return r;
}
const skip = (value) => ({ ok: null, value });

// ---- storage on the host page ---------------------------------------------------------------

await probe("storage", "IndexedDB", async () => {
  const db = await new Promise((res, rej) => {
    const r = indexedDB.open("graft-check", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("s");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  await new Promise((res, rej) => {
    const t = db.transaction("s", "readwrite");
    t.objectStore("s").put(new Uint8Array(70_000), "k");
    t.oncomplete = res;
    t.onerror = () => rej(t.error);
  });
  db.close();
  indexedDB.deleteDatabase("graft-check");
  return "write 70 KB ok";
});

await probe("storage", "OPFS on the page", async () => {
  if (!navigator.storage?.getDirectory) return skip("no navigator.storage.getDirectory");
  const root = await navigator.storage.getDirectory();
  const fh = await root.getFileHandle("graft-check.txt", { create: true });
  const writable = typeof fh.createWritable === "function";
  if (writable) {
    const w = await fh.createWritable();
    await w.write(new TextEncoder().encode("check"));
    await w.close();
  }
  const text = await (await fh.getFile()).text();
  await root.removeEntry("graft-check.txt");
  return { ok: true, value: { createWritable: writable, read: text } };
});

await probe("storage", "OPFS in a worker (sync access handles)", async () => {
  if (!navigator.storage?.getDirectory) return skip("no navigator.storage.getDirectory");
  const src = `onmessage = async () => {
    const out = {};
    try {
      const root = await navigator.storage.getDirectory();
      const fh = await root.getFileHandle("graft-check-sah", { create: true });
      out.sync = typeof fh.createSyncAccessHandle === "function";
      out.createWritable = typeof fh.createWritable === "function";
      if (out.sync) {
        const h = await fh.createSyncAccessHandle();
        h.write(new Uint8Array([1, 2, 3]), { at: 0 });
        h.flush();
        out.size = h.getSize();
        h.close();
        try {
          const ro = await fh.createSyncAccessHandle({ mode: "read-only" });
          out.readOnlyMode = ro.mode === "read-only";
          ro.close();
        } catch (e) { out.readOnlyMode = String(e.name); }
      }
      await root.removeEntry("graft-check-sah");
    } catch (e) { out.error = e.name + ": " + e.message; }
    postMessage(out);
  };`;
  const w = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
  const out = await new Promise((res) => {
    w.onmessage = (e) => res(e.data);
    w.postMessage(1);
  });
  w.terminate();
  if (out.error) throw new Error(out.error);
  return { ok: out.sync === true, value: out };
});

await probe("storage", "Web Locks", async () => {
  if (!navigator.locks) return { ok: false, value: "no navigator.locks" };
  let inner;
  await navigator.locks.request("graft-check", async () => {
    inner = await navigator.locks.request("graft-check", { ifAvailable: true }, (l) => l === null);
  });
  return { ok: inner === true, value: { ifAvailableWhileHeld: inner === true ? "null (ok)" : "granted" } };
});

await probe("storage", "BroadcastChannel", async () => {
  const a = new BroadcastChannel("graft-check");
  const b = new BroadcastChannel("graft-check");
  const got = new Promise((res) => (b.onmessage = (e) => res(e.data)));
  a.postMessage("ping");
  const v = await Promise.race([got, timeout(2000, "message")]);
  a.close();
  b.close();
  return v;
});

await probe("storage", "estimate / persisted", async () => {
  if (!navigator.storage?.estimate) return skip("no navigator.storage.estimate");
  const e = await navigator.storage.estimate();
  const persisted = await navigator.storage.persisted?.();
  return { ok: !!e, value: { usageMB: e ? Math.round((e.usage / 1e6) * 10) / 10 : null, quotaMB: e ? Math.round(e.quota / 1e6) : null, persisted: persisted ?? null } };
});

// ---- the whole stack: a host, a probe app on the runtime origin ------------------------------

const probeApp = {
  "graft.json": JSON.stringify({ graft: 1, id: "dev.graft.check.probe", name: "Probe", version: "1.0.0", entry: "/index.html" }),
  "index.html": `<!doctype html><meta charset="utf-8"><title>probe</title><script type="module">
import { connect } from "/__graft/sdk/app.js";
const app = await connect();
const o = { allow: "*" };
app.expose("probe.echo", (x) => x, o);
app.expose("probe.length", (b) => b.byteLength, o);
app.expose("probe.stream", async (mib) => {
  const t = performance.now();
  const rs = await app.call("host", "check.stream", mib);
  let n = 0;
  for (const r = rs.getReader(); ; ) { const { done, value } = await r.read(); if (done) break; n += value.byteLength; }
  return { bytes: n, ms: Math.round(performance.now() - t) };
}, o);
app.expose("probe.env", async () => {
  const out = { controlled: !!navigator.serviceWorker?.controller, crossOriginIsolated: globalThis.crossOriginIsolated ?? false };
  try {
    const c = await caches.open("graft-check");
    await c.put("/__check", new Response("x".repeat(1000)));
    const pack = new Blob(Array.from({ length: 10 }, () => "y".repeat(1000)));
    await c.put("/__pack", new Response(pack));
    out.cachePut = (await (await c.match("/__check")).text()).length === 1000;
    out.packSlice = (await (await (await c.match("/__pack")).blob()).slice(3000, 4000).text()).length === 1000;
    await caches.delete("graft-check");
  } catch (e) { out.cache = e.name + ": " + e.message; }
  try {
    out.resultingClientId = await new Promise((resolve, reject) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = (e) => { const v = e.data.v; resolve(!!v && v.self in v.bindings); };
      navigator.serviceWorker.controller.postMessage({ type: "state" }, [ch.port2]);
      setTimeout(() => reject(new Error("no answer")), 3000);
    });
  } catch (e) { out.resultingClientId = String(e.message); }
  try {
    await new Promise((res, rej) => { const r = indexedDB.open("graft-check-3p"); r.onsuccess = () => { r.result.close(); res(); }; r.onerror = () => rej(r.error); });
    out.indexedDB = true;
  } catch (e) { out.indexedDB = e.name; }
  try { localStorage.setItem("graft-check", "1"); localStorage.removeItem("graft-check"); out.localStorage = true; } catch (e) { out.localStorage = e.name; }
  if (document.hasStorageAccess) out.hasStorageAccess = await document.hasStorageAccess();
  return out;
}, o);
app.expose("probe.storage", async () => {
  const root = await app.storage.app();
  await root.file("check.txt").writeText("from the probe");
  const back = await root.file("check.txt").readText();
  const info = await app.storage.info();
  return { back, persistent: info.persistent };
}, o);
app.ready();
<\/script>`,
};

let host;
await probe("graft", "createHost", async () => {
  host = await createHost({ name: "Graft check", runtime: { origin: runtime }, storage: "auto", policy: { readyTimeoutMs: 20_000 } });
  host.expose("check.stream", (mib) => {
    let sent = 0;
    return new ReadableStream({ pull(c) { if (sent++ >= mib) c.close(); else c.enqueue(new Uint8Array(1 << 20)); } });
  });
  return { storage: host.storage.info().kind, degraded: host.storage.info().degraded ?? null };
});

let inst;
if (host) {
  await probe("runtime", "install and mount (cold)", async () => {
    await host.apps.install({ files: probeApp });
    const t = performance.now();
    inst = host.mount("dev.graft.check.probe", $("frames"));
    await inst.ready;
    return { ms: Math.round(performance.now() - t), timings: inst.timings };
  }, 30_000);
}

if (inst) {
  await probe("runtime", "service worker and caches in the iframe", async () => {
    const v = await inst.call("probe.env");
    return { ok: v.controlled === true && v.cachePut === true, value: v };
  });
  await probe("runtime", "warm mount (second instance)", async () => {
    const t = performance.now();
    const second = host.mount("dev.graft.check.probe", $("frames"));
    await second.ready;
    const ms = Math.round(performance.now() - t);
    await second.terminate();
    return { ms };
  }, 30_000);
  await probe("comm", "call round trip (median of 50)", async () => {
    const s = [];
    for (let i = 0; i < 55; i++) {
      const t = performance.now();
      await inst.call("probe.echo", i);
      if (i >= 5) s.push(performance.now() - t);
    }
    s.sort((a, b) => a - b);
    return { p50: Math.round(s[25] * 100) / 100, max: Math.round(s[s.length - 1] * 100) / 100 };
  });
  await probe("comm", "transfer an ArrayBuffer", async () => {
    const buf = new ArrayBuffer(1 << 20);
    const n = await inst.with({ transfer: [buf] }).call("probe.length", new Uint8Array(buf));
    return { ok: n === 1 << 20 && buf.byteLength === 0, value: { remoteLength: n, detached: buf.byteLength === 0 } };
  });
  await probe("comm", "PortStream 16 MiB", async () => {
    const v = await inst.call("probe.stream", 16);
    return { ok: v.bytes === 16 << 20, value: { ...v, MBps: Math.round((v.bytes / 1e6 / v.ms) * 1000) } };
  });
  await probe("storage", "app storage through the host", async () => {
    const v = await inst.call("probe.storage");
    const root = await host.storage.domain("app:dev.graft.check.probe").root();
    const hostSees = await root.file("check.txt").readText();
    return { ok: v.back === "from the probe" && hostSees === v.back, value: { ...v, hostSees } };
  });
}

$("status").textContent = results.every((r) => r.ok !== false) ? "done: all passed" : "done: " + results.filter((r) => r.ok === false).length + " failed";
$("json").value = JSON.stringify(report, null, 2);
$("copy").disabled = false;
$("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("json").value);
    $("copy").textContent = "Copied";
  } catch {
    $("json").select();
    document.execCommand("copy");
    $("copy").textContent = "Selected: copy it";
  }
};
$("persist").onclick = async () => {
  const granted = await navigator.storage?.persist?.();
  $("persist").textContent = "persist: " + granted;
};
document.title = "check done";
