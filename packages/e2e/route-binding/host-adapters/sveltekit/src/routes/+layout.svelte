<script>
  import { goto, afterNavigate, beforeNavigate } from "$app/navigation";
  import { page } from "$app/state";
  import { onMount } from "svelte";
  import { graftApp, useHostHistoryAdapter } from "@graftweb/svelte/host";
  import { APPS, rb, record, startHost } from "@rb";

  let { children } = $props();
  let host = $state(null);
  const adapter = useHostHistoryAdapter({ goto, afterNavigate, page });
  adapter.listen(record);
  // The page's guard: a traversal while blocked is cancelled.
  beforeNavigate((nav) => {
    if (rb().block && nav.type === "popstate") {
      rb().blocked++;
      nav.cancel();
    }
  });
  onMount(async () => {
    host = await startHost();
  });
</script>

<nav><a id="host-link" href="/products/9">host link</a> <a id="leave" href="/other">leave</a></nav>
{#if host}
  <main>{@render children()}</main>
  <aside><div style="height: 160px" use:graftApp={{ host, appId: APPS.panel, title: "panel", bind: { param: "panel", adapter } }}></div></aside>
{/if}
