import { connect } from "@graftweb/app";
import { Demo, Orders, type Order } from "./contract.js";

const app = await connect({ fallback: "standalone" });
const demo = app.remote("host", Demo);
const $ = (id: string) => document.getElementById(id)!;

let orders: Order[] = [];

async function render() {
  orders = await demo.listOrders();
  $("list").replaceChildren(
    ...orders.map((o) => {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.href = "/orders/" + o.id;
      a.textContent = o.customer + " · " + o.total + (o.overdue ? " · overdue" : "");
      a.onclick = (e) => {
        e.preventDefault();
        void select(o.id);
      };
      li.append(a);
      return li;
    }),
  );
}

async function select(id: string) {
  // The route goes to the host (instance.on("navigate")) through history.
  history.pushState(null, "", "/orders/" + id);
  const order = await demo.getOrder.with({ timeoutMs: 5_000 })(id);
  $("detail").textContent = JSON.stringify(order);
  app.emit(Orders.events.selected.name, { id });
}

// Methods: count may be called by any app (allow: "*"); select by the host only (the safe default).
app.expose(Orders.methods.count.name, () => orders.length, { allow: "*" });
app.expose(Orders.methods.select.name, (id: string) => select(id));

app.on(Demo.events.orderChanged.name, () => render(), { from: "host" });
app.on(
  Demo.events.beforeDelete.name,
  (payload, ev) => {
    const p = payload as { id: string };
    const order = orders.find((o) => o.id === p.id);
    if (($("protect") as HTMLInputElement).checked && order?.overdue) return ev.cancel("order " + p.id + " is overdue");
    return undefined;
  },
  { from: "host" },
);

// The host can ask for a route in place (instance.navigate).
app.onNavigate(async (route) => {
  const id = /^\/orders\/(\w+)/.exec(route)?.[1];
  if (id) await select(id);
});

app.onUpdate(({ version }) => {
  $("detail").textContent = "Version " + version + " is installed; reload to use it.";
});

await render();
app.setTitle("Orders");
app.ready();
