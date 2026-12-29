# React and `<graft-app>`

## Host: @graftweb/react/host

```tsx
import { GraftHostProvider, GraftApp, useHostMethod, useInstance } from "@graftweb/react/host";

export function Erp() {
  return (
    <GraftHostProvider options={{ name: "Acme ERP", runtime: { origin: "https://{app}.graftrun.example" } }} fallback={<Spinner />}>
      <HostMethods />
      <GraftApp
        appId="com.acme.report"
        params={{ orderId }}                 // a change reaches the app as app.context.params
        route={route}                        // controlled: a change asks the app to navigate
        onRouteChange={setRoute}
        keepAlive                            // unmount hibernates; mount again resumes
        fallback={<Skeleton />}              // until the app is ready
        errorFallback={(error, retry) => <Failed error={error} onRetry={retry} />}
        autoRestart={1}
        style={{ height: 600 }}              // or autoHeight={{ max: 800 }}: as tall as the app's content
      />
    </GraftHostProvider>
  );
}

function HostMethods() {
  useHostMethod("erp.getOrder", (id: string) => orders.get(id));   // always calls the latest function
  return null;
}
```

To tie the app's routes to the host URL, pass `bind` instead of `route`, with the adapter of your router:

```tsx
// inside <Route path="/products/*" element={<ProductsPage />} />
function ProductsPage() {
  const adapter = useHostHistoryAdapter({ location: useLocation(), navigationType: useNavigationType(), navigate: useNavigate() });
  return <GraftApp appId="com.acme.products" keepAlive bind={{ path: "/products", adapter, hostParams: ["lang"] }} />;
}
```

`useHostHistoryAdapter` (from `@graftweb/react/host`) takes React Router's values, or another router's with the same shape; see [Route binding](route-binding.md).

`className` and `style` go to `<GraftApp>`'s root element as they are, so it can be positioned or sized like any element (`className="absolute inset-0"`); the app's frame fills it. The Vue component takes `class` and `style` the same way. For the iframe itself, `frame={{ className, style }}` (style property names camelCase or kebab-case, values strings, such as `{ colorScheme: "dark", borderRadius: "12px" }`): a change applies to the current frame and to the frames made later for the instance, after hibernation for example. Vue's `:frame` and Svelte's `graftApp` `frame` take the same object.

`<GraftHostProvider>` creates the host once (or takes `host={…}`) and disposes it on unmount. `<GraftApp>` keeps one instance through React StrictMode's double mount and through quick remounts. Other hooks: `useGraftHost()`, `useInstance(appIdOrInstanceId)` → `{ instance, state }`, `useInstanceState(instance)`, `useHostEvent(name, fn, opts)`.

## App: @graftweb/react/app

```tsx
import { GraftProvider, useGraftMethod, useGraftEvent, useRemote, useStorageFile, useGraftRouteSync } from "@graftweb/react/app";
import { Erp } from "./contract";

createRoot(root).render(
  <GraftProvider options={{ fallback: "standalone" }} fallback={<p>Connecting…</p>}>
    <App />
  </GraftProvider>,
);

function App() {
  const erp = useRemote("host", Erp);
  const [notes, saveNotes] = useStorageFile("app", "notes.md");    // follows changes from elsewhere
  useGraftMethod("report.count", () => rows.length, { allow: "*" });
  useGraftEvent(Erp.events.orderChanged, (p) => refresh(p.id), { from: "host" });
  const location = useLocation();
  useGraftRouteSync(location.pathname + location.search + location.hash, useNavigate());
  …
}
```

`<GraftProvider>` connects, renders its children, then calls `app.ready()` — after the children's effects, so methods and subscriptions they register are in place. `useGraft()` gives the app, `useGraftContext()` its context (re-rendering on change). `useGraftRouteSync(location, navigate)` works with any router: it reports the location and calls `navigate` when the host asks.

`react` is a peer dependency; so are `@graftweb/host` (for `/host`) and `@graftweb/app` (for `/app`).

## Without a framework: <graft-app>

```html
<graft-app app-id="com.acme.report" route="/orders" params='{"orderId":"42"}' keep-alive style="height:600px"></graft-app>
<script type="module">
  import { createHost } from "@graftweb/host";
  import { defineGraftElement } from "@graftweb/host/element";
  defineGraftElement(await createHost({ runtime: { origin: "https://{app}.graftrun.example" } }));
  document.querySelector("graft-app").addEventListener("graft-state", (e) => console.log(e.detail.state));
</script>
```

Attributes: `app-id`, `instance-id`, `route`, `version`, `keep-alive`, `params` (JSON), and for [route binding](route-binding.md) `bind-path` or `bind-param` with `bind-host-params`, `bind-param-prefix`, `bind-search`, `bind-hash` and the others listed there, or `history="isolated"`; `auto-height` (with `auto-height-min` and `auto-height-max`) sizes the frame to the app's content; changing `route` or `params` navigates or updates the running app. Moving the element keeps the instance; removing it ends it (with `keep-alive`, hibernates it). `title`, `frame-class` and `frame-style` (CSS declarations) go to the iframe and follow changes; the iframe is in the element's shadow root, so page styles do not reach it: use `frame-style`, or adopt a style sheet into `element.shadowRoot` for `frame-class`. Events: `graft-state`, `graft-navigate`, `graft-error`. `element.instance` is the `AppInstance`.
