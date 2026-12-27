<script>
  import { onMount } from "svelte";
  import { kitAdapter, beforeNavigate } from "./adapter.js";
  let { children } = $props();
  let el;
  const lab = () => (window.__lab ??= { adapter: null, events: [], mounts: 0, frames: [], block: false });
  const adapter = kitAdapter();
  beforeNavigate((nav) => { if (lab().block && nav.type === "popstate") { lab().note = "cancelled " + nav.type; nav.cancel(); } });
  onMount(() => {
    const L = lab();
    L.adapter = adapter;
    L.mounts++;
    if (!el.__labTag) { el.__labTag = Math.random().toString(36).slice(2); L.frames.push(el.__labTag); }
    return adapter.listen((loc, kind) => L.events.push({ kind, url: loc.pathname + loc.search + loc.hash, state: loc.state ?? null }));
  });
</script>
<nav><a id="host-link" href="/products/9">host link</a></nav>
<iframe bind:this={el} srcdoc="<p>app frame</p>" title="app"></iframe>
{@render children()}
