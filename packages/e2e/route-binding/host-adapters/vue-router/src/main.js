import { createApp, defineComponent, h, onMounted } from "vue";
import { createRouter, createWebHistory, RouterLink, RouterView } from "vue-router";
import { GraftApp, GraftHostProvider, useHostHistoryAdapter } from "@graftweb/vue/host";
import { APPS, rb, record, startHost } from "@rb";

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/products/:rest(.*)*", component: { render: () => h(Products) } },
    { path: "/:other(.*)*", component: { render: () => h("p", "other") } },
  ],
});
// The page's guard: a traversal while blocked is refused.
router.beforeEach(() => {
  if (!rb().block) return true;
  rb().blocked++;
  return false;
});
const adapter = useHostHistoryAdapter(router);
adapter.listen(record);

const Products = defineComponent({
  setup() {
    onMounted(() => rb().mounts++);
    return () => h(GraftApp, { appId: APPS.products, keepAlive: true, title: "products", bind: { path: "/products", adapter, hostParams: ["lang"] }, style: { height: "160px" } });
  },
});

const host = await startHost();
const Root = defineComponent({
  render: () =>
    h(GraftHostProvider, { host }, () => [
      h("nav", [h(RouterLink, { id: "host-link", to: "/products/9" }, () => "host link"), " ", h(RouterLink, { id: "leave", to: "/other" }, () => "leave")]),
      h("main", [h(RouterView)]),
      h("aside", [h(GraftApp, { appId: APPS.panel, title: "panel", bind: { param: "panel", adapter }, style: { height: "160px" } })]),
    ]),
});
createApp(Root).use(router).mount("#app");
