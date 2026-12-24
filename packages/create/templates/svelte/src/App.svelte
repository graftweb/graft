<script lang="ts">
  import { getGraft, graftMethod, storageFile } from "@graftweb/svelte/app";

  const app = getGraft();

  // A host method (in development: graft.dev.ts).
  let greeting = $state("Connecting…");
  app.call("host", "demo.greet", app.context.appId).then(
    (g) => (greeting = String(g)),
    (e) => (greeting = `(no host method: ${e.code})`),
  );

  // A method the host may call. Other apps may not, unless you add allow: "*" or a list.
  graftMethod("app.ping", () => "pong");

  // Data lives in the host's storage, in this app's private domain.
  const file = storageFile("app", "note.txt");
  let note = $state("");
  $effect(() => {
    note = $file.text ?? "";
  });
</script>

<h1>{{title}}</h1>
<p id="greeting">{greeting}</p>
<textarea id="note" bind:value={note} rows="4" cols="40" placeholder="Saved in this app's storage domain" disabled={$file.loading}></textarea>
<button id="save" onclick={() => file.save(note)}>Save</button>
