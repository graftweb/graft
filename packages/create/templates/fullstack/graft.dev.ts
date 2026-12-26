// What the simulated host at /__graft/dev offers this app while you develop it: rootstock.fetch, as a real host
// registers it with rootstockProxy. The app's backend runs in rootstock dev (npm run dev).
import { rootstockProxy, type ProxyHost } from "@graftweb/rootstock-graft/host";

const methods: Record<string, (...args: any[]) => unknown> = {};
const host: ProxyHost = {
  expose(name, fn) {
    methods[name] = fn;
    return () => delete methods[name];
  },
};

rootstockProxy(host, {
  // The tenant "dev" on rootstock dev's gateway, through the proxy in vite.config.ts.
  gateway: location.origin + "/__rootstock/dev",
  // A host's backend checks its session, signs a user assertion (azp: the calling app; the target backend) and
  // exchanges it at the gateway's POST /v1/token. In development, rootstock dev's local host does both, for its
  // default user. scope comes from the app: a host may only narrow the token with it.
  getToken: async ({ azp, target }) => {
    const res = await fetch("/__rootstock-host/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app: target, azp }),
    });
    if (!res.ok) throw new Error("rootstock dev's local host answered " + res.status + ": is npm run dev running?");
    return res.json();
  },
});

export default {
  methods,
  context: { params: {}, locale: "en" },
};
