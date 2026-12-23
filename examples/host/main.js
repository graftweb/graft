import { createHost } from "@graftweb/host";

const $ = (id) => document.getElementById(id);
const log = (...parts) => {
  const li = document.createElement("li");
  li.textContent = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
  $("log").prepend(li);
};

// The orders the host "owns"; apps read them through host methods.
const orders = new Map([
  ["1", { id: "1", customer: "Acme", total: 120, overdue: false }],
  ["2", { id: "2", customer: "Globex", total: 540, overdue: true }],
  ["3", { id: "3", customer: "Initech", total: 75, overdue: true }],
]);

const host = await createHost({
  name: "Graft host demo",
  locale: navigator.language,
  // ?runtime=<origin template> embeds another runtime origin, such as the public one (https://{app}.graftrun.top).
  runtime: { origin: new URLSearchParams(location.search).get("runtime") ?? "http://{app}.localhost:8788" },
  debug: true,
});
$("status").textContent = "ready";
// For the end-to-end tests, which drive this page (packages/e2e/tests/examples.spec.ts).
globalThis.graftDemo = { host };

// Host methods: every installed app may call them (docs/design/04 §SDK.4.3).
host.expose("demo.listOrders", (query = {}) => [...orders.values()].filter((o) => !query.overdue || o.overdue));
host.expose("demo.getOrder", (id, ctx) => {
  log("demo.getOrder from", ctx.caller.kind === "app" ? ctx.caller.appId : "host", id);
  const order = orders.get(String(id));
  if (!order) throw new Error("no order " + id);
  return order;
});

host.onLifecycle("instance", (e) => log("instance", e.instance.appId, e.prev, "→", e.state));
host.on("orders.selected", (p, ev) => log("orders.selected from", ev.source.appId, p), { from: "*" });

// Install from files fetched from this repository: the package is only data to the host.
async function filesOf(base, names) {
  const files = {};
  for (const name of names) files[name] = new Uint8Array(await (await fetch(base + name)).arrayBuffer());
  return files;
}

$("install").onclick = async () => {
  const notes = await filesOf("../apps/vanilla-notes/", ["graft.json", "index.html"]);
  log("validate notes", await host.apps.validate({ files: notes }));
  log("installed", (await host.apps.install({ files: notes })).appId);
  const list = await (await fetch("../apps/vite-orders/dist/files.json")).json();
  const built = await filesOf("../apps/vite-orders/dist/", list);
  log("installed", (await host.apps.install({ files: built })).appId);
};

const mounted = {};
const watch = (inst) => {
  inst.on("error", (e) => log("app error", inst.appId, e.message));
  inst.on("navigate", (route) => log("route", inst.appId, route));
  inst.on("title", (title) => log("title", inst.appId, title));
  return inst;
};
$("mount-notes").onclick = () => {
  mounted.notes = watch(host.mount("dev.graft.example.notes", $("notes"), { params: { greeting: "hello" } }));
};
$("mount-orders").onclick = async () => {
  mounted.orders = watch(host.mount("dev.graft.example.orders", $("orders"), { route: "/orders" }));
  // Calls made before ready wait for it.
  log("orders.count →", await mounted.orders.call("orders.count"));
};

$("emit").onclick = () => {
  orders.get("2").total += 10;
  host.emit("demo.orderChanged", { id: "2" });
};

// A cancelable awaitable event: any subscriber may veto (docs/design/02 §6.3).
$("delete").onclick = async () => {
  const r = await host.emit("demo.beforeDelete", { id: "2" }, { await: true, cancelable: true });
  log(r.cancelled ? "delete vetoed: " + r.reason : "delete allowed", r.payload);
};

$("hibernate").onclick = () => Promise.all([...host.instances.values()].map((i) => i.hibernate()));
$("resume").onclick = () => Promise.all([...host.instances.values()].map((i) => i.resume()));
$("diag").onclick = () => log("diagnostics", host.diagnostics());

// The debugging panel, loaded on demand: Ctrl+Shift+G or the button.
let devtools;
const loadDevtools = async () => (devtools ??= (await import("@graftweb/devtools")).mountDevtools(host));
$("devtools").onclick = async () => (await loadDevtools()).toggle();
document.addEventListener("keydown", (e) => {
  if (!devtools && e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "g") void loadDevtools().then((d) => d.open());
});
