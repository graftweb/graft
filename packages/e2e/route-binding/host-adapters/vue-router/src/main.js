import { createApp, defineComponent, h, onMounted, ref } from "vue";
import { createRouter, createWebHistory, RouterLink, RouterView } from "vue-router";
import { lab, record, tagFrame, splitLocation } from "@lab";

/**
 * A host history adapter over vue-router: router.push / replace with { path, query, hash, state: { graft } };
 * history.listen() sees pops (traverse); push and replace are told apart by wrapping router.push / replace.
 */
function vueRouterAdapter(router) {
  const fns = new Set();
  let pending = null;
  let pop = false;
  let started = false;
  router.isReady().then(() => (started = true));
  const loc = () => ({ ...splitLocation(), state: history.state?.graft });
  router.options.history.listen(() => (pop = true));
  const push = router.push.bind(router);
  const replace = router.replace.bind(router);
  router.push = (to) => ((pending ??= "push"), push(to));
  router.replace = (to) => ((pending ??= "replace"), replace(to));
  router.afterEach((to, from, failure) => {
    const kind = pop ? "traverse" : pending ?? "push";
    pop = false;
    pending = null;
    if (failure || !started) return; // the initial navigation is not a change
    fns.forEach((f) => f(loc(), kind));
  });
  return {
    stateful: true,
    current: loc,
    navigate(url, o) {
      const u = new URL(url, location.origin);
      const to = { path: u.pathname, query: Object.fromEntries(u.searchParams), hash: u.hash, state: { graft: o.state } };
      pending = o.replace ? "replace" : "push";
      return (o.replace ? replace(to) : push(to)).then(() => {});
    },
    listen(fn) { fns.add(fn); return () => fns.delete(fn); },
    go: (d) => router.go(d),
  };
}

const Products = defineComponent({
  setup() {
    const el = ref(null);
    onMounted(() => { lab().mounts++; tagFrame(el.value); });
    return () => h("iframe", { ref: el, srcdoc: "<p>app frame</p>" });
  },
});
const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/products/:rest(.*)*", component: Products },
    { path: "/:other(.*)*", component: { render: () => h("p", "other") } },
  ],
});
router.beforeEach(() => (lab().block ? false : true));
const L = lab();
L.adapter = vueRouterAdapter(router);
L.adapter.listen(record);
createApp({ render: () => [h("nav", [h(RouterLink, { id: "host-link", to: "/products/9" }, () => "host link")]), h(RouterView)] }).use(router).mount("#app");
