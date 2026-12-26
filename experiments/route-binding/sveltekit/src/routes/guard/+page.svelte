<script>
  import { beforeNavigate } from '$app/navigation';
  beforeNavigate((nav) => { if (!window.__allow) nav.cancel(); });
</script>
<p id="guard">guarded</p>
