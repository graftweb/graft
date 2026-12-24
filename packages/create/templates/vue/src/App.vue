<script setup lang="ts">
import { ref, watch } from "vue";
import { useGraft, useGraftMethod, useStorageFile } from "@graftweb/vue/app";

const app = useGraft();

// A host method (in development: graft.dev.ts).
const greeting = ref("Connecting…");
app.call("host", "demo.greet", app.context.appId).then(
  (g) => (greeting.value = String(g)),
  (e) => (greeting.value = `(no host method: ${e.code})`),
);

// A method the host may call. Other apps may not, unless you add allow: "*" or a list.
useGraftMethod("app.ping", () => "pong");

// Data lives in the host's storage, in this app's private domain.
const { text, save, loading } = useStorageFile("app", "note.txt");
const note = ref("");
watch(text, (t) => (note.value = t ?? ""), { immediate: true });
</script>

<template>
  <h1>{{title}}</h1>
  <p id="greeting">{{ greeting }}</p>
  <textarea id="note" v-model="note" rows="4" cols="40" placeholder="Saved in this app's storage domain" :disabled="loading"></textarea>
  <button id="save" @click="save(note)">Save</button>
</template>
