import { connect } from "@graftweb/app";
import { backend } from "@graftweb/rootstock-graft/app";

// "standalone": opened outside a host (vite without /__graft/dev), run with a local stand-in that has no backend.
const app = await connect({ fallback: "standalone" });
// The app's own backend, through the host (rootstock.fetch): the app holds no credential.
const api = backend(app);
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

async function refresh() {
  const res = await api.fetch("/notes");
  if (!res.ok) throw new Error((await res.text()) || res.statusText);
  const { notes } = (await res.json()) as { notes: { id: number; text: string }[] };
  $("notes").replaceChildren(...notes.map((n) => Object.assign(document.createElement("li"), { textContent: n.text })));
  $("status").textContent = notes.length + (notes.length === 1 ? " note" : " notes");
}

const failed = (e: unknown) => ($("status").textContent = "The backend is not reachable: " + ((e as Error)?.message ?? String(e)) + (window.top === window ? " (open /__graft/dev)" : ""));

$<HTMLFormElement>("add").onsubmit = async (event) => {
  event.preventDefault();
  const text = $<HTMLInputElement>("text");
  const res = await api.fetch("/notes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: text.value }) });
  if (res.ok) text.value = "";
  await refresh().catch(failed);
};

app.ready();
await refresh().catch(failed);
