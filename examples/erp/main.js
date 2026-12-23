// An ERP-style host (examples/README.md): orders it owns, a shared storage domain of invoices for apps,
// a cancelable event before deleting an order, and an assistant that generates an app, packs and checks it
// in the browser (@graftweb/pack), previews it as a draft and publishes it.
import { createHost } from "@graftweb/host";
import { packFiles, formatIssues } from "@graftweb/pack";

const $ = (id) => document.getElementById(id);
const log = (...parts) => {
  const li = document.createElement("li");
  li.textContent = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
  $("log").prepend(li);
};

const APP_ID = "com.acme.erp.overdue-board";
const INVOICES = "com.acme.erp/invoices";
const today = "2026-12-23";

const orders = new Map(
  [
    { id: "1001", customer: "Acme", total: 120, due: "2027-01-15" },
    { id: "1002", customer: "Globex", total: 540, due: "2026-12-01" },
    { id: "1003", customer: "Initech", total: 75, due: "2026-11-20" },
    { id: "1004", customer: "Umbrella", total: 310, due: "2027-02-01" },
  ].map((o) => [o.id, o]),
);
const isOverdue = (o) => o.due < today;

// The runtime origin: ?runtime=… or, locally, {app}.<this host> (docs/guide/runtime-origin.md).
const runtime = new URLSearchParams(location.search).get("runtime") ?? location.protocol + "//{app}." + location.host;
const host = await createHost({ name: "Acme ERP", locale: "en", runtime: { origin: runtime } });
globalThis.graftErp = { host };

// Host methods every app may call.
host.expose("erp.listOrders", (query = {}) => [...orders.values()].filter((o) => !query.overdue || isOverdue(o)).map((o) => ({ ...o, overdue: isOverdue(o) })));
host.expose("erp.getOrder", (id) => {
  const o = orders.get(String(id));
  if (!o) throw new Error("no order " + id);
  return { ...o, overdue: isOverdue(o) };
});

// A shared storage domain the host owns: apps under com.acme.erp. may read it.
const invoices = host.storage.domain("shared:" + INVOICES);
async function publishInvoices() {
  const root = await invoices.root();
  await root.file("open.json").writeJSON([...orders.values()].map((o) => ({ order: o.id, customer: o.customer, amount: o.total, due: o.due })));
}
await publishInvoices();
await invoices.setAcl({ owner: "host", readers: ["com.acme.erp.*"], writers: [] });

// Orders, and deleting one: apps may veto (a cancelable, awaited event).
function renderOrders() {
  $("orders").replaceChildren(
    ...[...orders.values()].map((o) => {
      const tr = document.createElement("tr");
      if (isOverdue(o)) tr.className = "overdue";
      for (const v of [o.id, o.customer, o.total, o.due]) {
        const td = document.createElement("td");
        td.textContent = String(v);
        tr.append(td);
      }
      const td = document.createElement("td");
      const del = document.createElement("button");
      del.textContent = "Delete";
      del.dataset.order = o.id;
      del.onclick = () => deleteOrder(o.id);
      td.append(del);
      tr.append(td);
      return tr;
    }),
  );
}
async function deleteOrder(id) {
  const r = await host.emit("erp.beforeDelete", { id }, { await: true, cancelable: true, timeoutMs: 5_000 });
  if (r.cancelled) {
    $("notice").textContent = "Not deleted: " + (r.reason ?? "an app said no");
    log("delete vetoed", id, r.reason);
    return;
  }
  orders.delete(id);
  $("notice").textContent = "";
  renderOrders();
  await publishInvoices();
  host.emit("erp.orderDeleted", { id });
  log("deleted", id);
}
renderOrders();

// What an assistant would get in its prompt.
$("capabilities").textContent = host.describeForAI({ forApp: APP_ID });

// The "assistant": a template standing in for a model's answer.
const manifest = {
  $schema: "https://graft.dev/schema/graft.v1.json",
  graft: 1,
  id: APP_ID,
  name: "Overdue invoices",
  version: "0.1.0",
  uses: { methods: ["erp.listOrders"], events: ["erp.beforeDelete", "erp.orderDeleted"] },
  storage: { shared: [{ name: INVOICES, access: "r" }] },
};
const generated = `<!doctype html>
<meta charset="utf-8">
<title>Overdue invoices</title>
<style>body { font: 13px system-ui, sans-serif; margin: .75rem } li { color: #a40000 }</style>
<h3>Overdue invoices</h3>
<ul id="list"></ul>
<p id="total"></p>
<script type="module">
  import { connect } from "/__graft/sdk/app.js";
  const app = await connect({ fallback: "standalone" });
  const today = "${today}";
  const invoices = (await app.storage.shared("${INVOICES}")).file("open.json");

  async function render() {
    const rows = (await invoices.readJSON()).filter((i) => i.due < today);
    document.getElementById("list").replaceChildren(...rows.map((i) => {
      const li = document.createElement("li");
      li.textContent = i.customer + " · " + i.amount + " · due " + i.due;
      return li;
    }));
    document.getElementById("total").textContent = "Total overdue: " + rows.reduce((s, i) => s + i.amount, 0);
  }

  // Keep overdue orders from being deleted.
  app.on("erp.beforeDelete", async ({ id }, ev) => {
    const order = (await app.call("host", "erp.listOrders", { overdue: true })).find((o) => o.id === id);
    return order ? ev.cancel("order " + id + " is overdue") : undefined;
  }, { from: "host" });
  app.on("erp.orderDeleted", render, { from: "host" });
  invoices.watch(render);

  await render();
  app.setTitle("Overdue invoices");
  app.ready();
<\/script>
`;

let draftId = null;
let draftInstance = null;
let version = 0;

const currentFiles = () => {
  const m = { ...manifest, version: "0.1." + version };
  return { "graft.json": JSON.stringify(m, null, 2), "index.html": $("code").value };
};

$("generate").onclick = () => {
  $("code").value = generated;
  log("generated", APP_ID);
};

$("check").onclick = async () => {
  const r = await packFiles(currentFiles());
  log(r.ok ? "check: ok, " + r.bytes.length + " bytes" : "check: " + formatIssues(r.issues));
  return r;
};

$("preview").onclick = async () => {
  version++;
  const packed = await packFiles(currentFiles());
  if (!packed.ok) return log("check: " + formatIssues(packed.issues));
  // A draft has an id, origin and grant of its own; grant it read access to the invoices for the preview.
  const draft = await host.apps.install(packed.bytes, { draft: true });
  draftId = draft.appId;
  const acl = (await invoices.getAcl()) ?? { owner: "host", readers: [], writers: [] };
  if (!acl.readers.includes(draftId)) await invoices.setAcl({ ...acl, readers: [...acl.readers, draftId] });
  void draftInstance?.terminate();
  draftInstance = host.mount(draftId, $("draft"));
  draftInstance.on("error", (e) => log("draft error:", e.message));
  await draftInstance.ready;
  $("publish").disabled = false;
  log("preview", draftId, "version 0.1." + version);
};

$("publish").onclick = async () => {
  if (!draftId) return;
  void draftInstance?.terminate();
  draftInstance = null;
  const app = await host.apps.publish(draftId);
  log("published", app.appId, app.activeVersion);
  draftId = null;
  $("publish").disabled = true;
  const running = [...host.instances.values()].find((i) => i.appId === APP_ID);
  if (!running) host.mount(APP_ID, $("published"));
};

// The debugging panel, loaded on demand (Ctrl+Shift+G once loaded).
let devtools;
$("devtools").onclick = async () => (devtools ??= (await import("@graftweb/devtools")).mountDevtools(host)).toggle();

$("status").textContent = "ready";
