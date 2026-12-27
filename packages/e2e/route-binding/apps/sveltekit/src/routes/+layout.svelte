<script>
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  let { children } = $props();
</script>
<nav><a id="to-home" href="/">home</a><a id="to-a" href="/a">a</a><a id="to-b" href="/b">b</a><a id="to-item" href="/items/2?tab=x">item2</a><a id="to-guard" href="/guard">guard</a><a id="to-long" href="/long">long</a>
<button id="back" onclick={() => history.back()}>back</button><button id="replace-b" onclick={() => goto('/b', { replaceState: true })}>replace b</button></nav>
<p id="where">{page.url.pathname + page.url.search + page.url.hash}</p>
{@render children()}
