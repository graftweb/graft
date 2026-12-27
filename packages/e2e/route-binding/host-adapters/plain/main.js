// A host page without a router: the History API adapter (default) or the Navigation API adapter.
import { historyAdapter, navigationAdapter } from "@graftweb/host/bind";
import { APPS, rb, record, startHost } from "@rb";

// The adapter: sessionStorage "adapter" ("history", default, or "navigation"), so the URL stays the bound apps'.
const mode = sessionStorage.getItem("adapter") ?? "history";
const L = rb();
L.mode = mode;
const navigation = mode === "navigation" && "navigation" in window;
const adapter = navigation ? navigationAdapter({ intercept: (u) => u.pathname === "/products" || u.pathname.startsWith("/products/") }) : historyAdapter();
if (navigation) {
  // The page's guard: a traversal while blocked is cancelled.
  window.navigation.addEventListener("navigate", (e) => {
    if (L.block && e.navigationType === "traverse" && e.cancelable) {
      L.blocked++;
      e.preventDefault();
    }
  });
}
adapter.listen(record);
const host = await startHost();
const box = (parent, appId) => {
  const el = document.createElement("div");
  el.dataset.graftApp = appId;
  parent.append(el);
  return el;
};
host.mount(APPS.products, box(document.getElementById("page"), APPS.products), { bind: { path: "/products", adapter, hostParams: ["lang"] }, frame: { title: "products" } });
host.mount(APPS.panel, box(document.getElementById("side"), APPS.panel), { bind: { param: "panel", adapter }, frame: { title: "panel" } });
L.mounts++;

// The host navigating by itself, not through the adapter.
document.getElementById("host-link").addEventListener("click", (e) => {
  e.preventDefault();
  if (navigation) window.navigation.navigate("/products/9");
  else history.pushState(null, "", "/products/9");
});
