// What every host page shares: the host (createHost, the test app installed twice), and what the tests read
// (window.__rb). The pages bind the app "products" to /products and the app "panel" to ?panel=.
import { createHost } from "@graftweb/host";

export const RUNTIME_PORT = 5110;
export const APPS = { products: "com.e2e.ha.products", panel: "com.e2e.ha.panel" };

export function rb() {
  const w = window;
  return (w.__rb ??= { host: null, ready: false, events: [], mounts: 0, block: false, blocked: 0, note: null });
}

/** Record an adapter's listen() callback. */
export function record(loc, kind) {
  rb().events.push(kind + " " + loc.pathname + loc.search + loc.hash);
}

let started;
/** The page's host, with both apps installed (once per page). */
export function startHost() {
  return (started ??= (async () => {
    // An origin salt per host page: the pages share one site (localhost), so without it their apps would share runtime
    // origins, and in a WebDriver session (one browser profile for every page) one page's service worker and packages.
    const runtime = { origin: "http://{app}.localhost:" + RUNTIME_PORT, originSalt: location.host };
    const host = await createHost({ name: "host adapters e2e", runtime, storage: "memory" });
    for (const name of Object.keys(APPS)) {
      const base = "http://localhost:" + RUNTIME_PORT + "/rb/pkg/" + name + "/";
      const pkg = await (await fetch(base)).json();
      const files = { "graft.json": JSON.stringify(pkg.manifest) };
      for (const f of pkg.files) files[f] = new Uint8Array(await (await fetch(base + f)).arrayBuffer());
      await host.apps.install({ files });
    }
    rb().host = host;
    rb().ready = true;
    return host;
  })());
}
