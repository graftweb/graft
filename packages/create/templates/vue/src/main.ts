import { createApp, h } from "vue";
import { GraftProvider } from "@graftweb/vue/app";
import App from "./App.vue";

// GraftProvider connects, renders App, then calls app.ready(): what App registers in setup is in place by then.
// "standalone": opened outside a host (vite without /__graft/dev), run with a local stand-in.
createApp({
  render: () => h(GraftProvider, { options: { fallback: "standalone" } }, { default: () => h(App), fallback: () => h("p", "Connecting…") }),
}).mount("#app");
