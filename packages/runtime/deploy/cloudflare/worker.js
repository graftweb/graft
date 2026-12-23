// The runtime origin on Cloudflare Workers with static assets (docs/design/01 §3.4–3.5): the files of @graftweb/runtime's
// dist/site under /__graft/, the loader page for every other path (the catch-all that makes the origin self-healing),
// and the headers of deploy/headers.mjs on every response. One Worker serves every <key>.<domain>.
import { LOADER, COMMON, headersFor } from "../headers.mjs";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("method not allowed", { status: 405, headers: { ...COMMON, Allow: "GET, HEAD" } });
    }
    const path = url.pathname;
    const loader = !path.startsWith("/__graft/") || path === "/__graft/init" || path === LOADER;
    const asset = await env.ASSETS.fetch(new Request(new URL(loader ? LOADER : path, url), request));
    if (asset.status === 404) return new Response("not found", { status: 404, headers: { ...COMMON, "Content-Type": "text/plain; charset=utf-8" } });
    const headers = new Headers(asset.headers);
    for (const [k, v] of Object.entries(headersFor(path, { loader, frameAncestors: env.FRAME_ANCESTORS || "*" }))) headers.set(k, v);
    if (loader) headers.set("Content-Type", "text/html; charset=utf-8");
    return new Response(asset.body, { status: asset.status === 304 ? 304 : 200, headers });
  },
};
