import { createApp, h, defineComponent } from "vue";
import { createRouter, createWebHistory, createWebHashHistory, RouterLink, RouterView, useRoute, useRouter, onBeforeRouteLeave } from "vue-router";
export function start(history) {
  const P = (t) => ({ render: () => h("p", t) });
  const Guard = defineComponent({ setup() { onBeforeRouteLeave(() => !!window.__allow); return () => h("p", { id: "guard" }, "guarded"); } });
  const Long = { render: () => h("div", [h("div", { class: "tall" }), h(RouterLink, { id: "long-to-a", to: "/a" }, () => "a (bottom)")]) };
  const router = createRouter({ history, routes: [
    { path: "/", component: P("home") }, { path: "/a", component: P("a") }, { path: "/b", component: P("b") },
    { path: "/items/:id", component: P("item") }, { path: "/guard", component: Guard }, { path: "/long", component: Long } ],
    scrollBehavior(to, from, saved) { return saved || { top: 0 }; } });
  const L = (id, to, t) => h(RouterLink, { id, to }, () => t);
  const App = defineComponent({ setup() { const route = useRoute(); const r = useRouter();
    return () => [h("nav", [L("to-home", "/", "home"), L("to-a", "/a", "a"), L("to-b", "/b", "b"), L("to-item", "/items/2?tab=x", "item2"), L("to-guard", "/guard", "guard"), L("to-long", "/long", "long"),
      h("button", { id: "back", onClick: () => r.back() }, "back"), h("button", { id: "replace-b", onClick: () => r.replace("/b") }, "replace b")]),
      h("p", { id: "where" }, route.fullPath), h(RouterView)]; } });
  createApp(App).use(router).mount("#root");
}
