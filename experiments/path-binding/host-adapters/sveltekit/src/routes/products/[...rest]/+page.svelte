<script>
  import { page } from "$app/state";
  import { onMount } from "svelte";
  onMount(() => { const L = (window.__lab ??= { adapter: null, events: [], mounts: 0, frames: [], block: false }); L.pageMounts = (L.pageMounts ?? 0) + 1; });
  $effect(() => { if (window.__lab) window.__lab.params = { rest: page.params.rest, url: page.url.pathname }; });
</script>
<p id="page">page {page.params.rest}</p>
