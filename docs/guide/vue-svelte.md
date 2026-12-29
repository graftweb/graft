# Vue and Svelte

The same capabilities as the [React bindings](react.md), in each framework's idiom.

## Vue: @graftweb/vue

### Host

```ts
// Erp.vue (script setup)
import { GraftHostProvider, GraftApp } from "@graftweb/vue/host";
const options = { name: "Acme ERP", runtime: { origin: "https://{app}.graftrun.example" } };
```

```html
<GraftHostProvider :options="options">
  <template #fallback><Spinner /></template>
  <HostMethods />
  <GraftApp
    app-id="com.acme.report"
    :params="{ orderId }"
    :route="route"
    @route-change="route = $event"
    keep-alive
    :auto-restart="1"
    style="height: 600px"
  >
    <template #fallback><Skeleton /></template>
    <template #error="{ error, retry }"><Failed :error="error" @retry="retry" /></template>
  </GraftApp>
</GraftHostProvider>
```

A change of `params` reaches the app as `app.context.params`; `route` is controlled (a change asks the app to navigate); with `keep-alive`, unmounting hibernates the instance and mounting again resumes it. `:auto-height="{ max: 800 }"` (or `auto-height`) makes the frame as tall as the app's content.

```ts
// HostMethods.vue: registered while the component is mounted
import { useHostMethod } from "@graftweb/vue/host";
useHostMethod("erp.getOrder", (id: string) => orders.get(id));
```

To tie the app's routes to the host URL, pass `:bind` instead of `:route`, with vue-router's adapter (on a route such as `/products/:rest(.*)*`); see [Route binding](route-binding.md):

```html
<!-- const adapter = useHostHistoryAdapter(useRouter()), from @graftweb/vue/host -->
<GraftApp app-id="com.acme.products" keep-alive :bind="{ path: '/products', adapter, hostParams: ['lang'] }" />
```

Also: `provideGraftHost(host)` (for a host created elsewhere), `useGraftHost()`, `useInstance(appIdOrInstanceId)` → `{ instance, state }` refs, `useInstanceState(instance)`, `useHostEvent(name, fn, opts)`. Events of `<GraftApp>`: `ready`, `state-change`, `route-change`, `app-error`.

### App

```ts
// main.ts
import { createApp, h } from "vue";
import { GraftProvider } from "@graftweb/vue/app";
createApp({ render: () => h(GraftProvider, { options: { fallback: "standalone" } }, { default: () => h(App) }) }).mount("#app");
```

```ts
// in a component's setup
import { useGraftMethod, useGraftEvent, useRemote, useStorageFile, useGraftRouteSync } from "@graftweb/vue/app";
useGraftMethod("report.render", (id: string) => render(id));        // registered before ready()
useGraftEvent("erp.orderChanged", reload, { from: "host" });
const erp = useRemote("host", Erp);                                  // typed with a contract
const { text, save, loading } = useStorageFile("app", "notes.txt");  // follows changes from elsewhere
useGraftRouteSync(useRouter());                                      // vue-router and the host in step
```

`<GraftProvider>` connects, then renders its default slot and calls `app.ready()` once the slot is mounted: methods and subscriptions registered in the children's `setup` are in place by then (`:auto-ready="false"` to call it yourself). Also `useGraft()`, `useGraftContext()` (a ref that follows the host's updates) and `provideGraft(app)`.

## Svelte: @graftweb/svelte

Plain modules, for Svelte 4 and 5: an action for the host side, stores and functions for the app side. Functions that subscribe clean up when the component that called them is destroyed.

### Host

```svelte
<script>
  import { getGraftHost, graftApp, hostMethod, instanceState } from "@graftweb/svelte/host";
  const host = getGraftHost();                 // set by an ancestor with setGraftHost(host)
  hostMethod("erp.getOrder", (id) => orders.get(id));
  let route = "/";
  let state;
</script>

<div
  style="height: 600px"
  use:graftApp={{ host, appId: "com.acme.report", params: { orderId }, route, keepAlive: true,
                  onRouteChange: (r) => (route = r), onStateChange: (s) => (state = s),
                  onCrash: (e, instance) => showRetry(() => instance.resume()) }}
/>
{#if state !== "ready"}<Skeleton />{/if}
```

To tie the app's routes to the host URL, pass `bind` instead of `route`. In SvelteKit, bind in the layout of the bound path (`src/routes/products/+layout.svelte`) with SvelteKit's adapter; see [Route binding](route-binding.md):

```svelte
<script>
  import { goto, afterNavigate } from "$app/navigation";
  import { page } from "$app/state";
  import { graftApp, useHostHistoryAdapter } from "@graftweb/svelte/host";
  const adapter = useHostHistoryAdapter({ goto, afterNavigate, page });
</script>

<div style="height: 600px" use:graftApp={{ host, appId: "com.acme.products", keepAlive: true, bind: { path: "/products", adapter } }} />
```

`autoHeight: true` (or `{ min, max }`) makes the frame as tall as the app's content. The element gets `data-state`; `params` and `route` changes go to the instance; another `appId` or `instanceId` is another instance; removing the element ends it (`keepAlive`: hibernates). Stores: `instanceOf(appIdOrInstanceId)`, `instanceState(instance)`; `onHostEvent(name, fn, opts)`.

### App

```ts
// main.ts (Svelte 5)
import { mount } from "svelte";
import { connect } from "@graftweb/app";
import { graftContext } from "@graftweb/svelte/app";
const app = await connect({ fallback: "standalone" });
mount(App, { target: document.body, context: graftContext(app) });
```

```svelte
<script>
  import { getGraft, graftMethod, onGraftEvent, storageFile, contextStore } from "@graftweb/svelte/app";
  const app = getGraft();
  graftMethod("report.render", (id) => render(id));
  onGraftEvent("erp.orderChanged", reload, { from: "host" });
  const notes = storageFile("app", "notes.txt");   // $notes.text, $notes.loading; notes.save(text)
  const context = contextStore();                   // $context.params, $context.locale
  app.ready();
</script>
```

`graftRouteSync(locationStore, navigate)` keeps a client-side router and the host in step; `remote(target, contract?)` gives a remote.
