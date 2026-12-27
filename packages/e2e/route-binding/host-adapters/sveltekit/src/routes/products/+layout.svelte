<script>
  import { goto, afterNavigate } from "$app/navigation";
  import { page } from "$app/state";
  import { onMount } from "svelte";
  import { graftApp, useHostHistoryAdapter } from "@graftweb/svelte/host";
  import { APPS, rb, record, startHost } from "@rb";

  let { children } = $props();
  let host = $state(null);
  const adapter = useHostHistoryAdapter({ goto, afterNavigate, page });
  onMount(async () => {
    rb().mounts++;
    host = await startHost();
  });
</script>

{#if host}
  <div style="height: 160px" use:graftApp={{ host, appId: APPS.products, keepAlive: true, title: "products", bind: { path: "/products", adapter, hostParams: ["lang"] } }}></div>
{/if}
{@render children()}
