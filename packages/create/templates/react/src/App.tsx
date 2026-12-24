import { useEffect, useState } from "react";
import { useGraft, useGraftMethod, useStorageFile } from "@graftweb/react/app";

export function App() {
  const app = useGraft();

  // A host method (in development: graft.dev.ts).
  const [greeting, setGreeting] = useState("Connecting…");
  useEffect(() => {
    app.call("host", "demo.greet", app.context.appId).then(
      (g) => setGreeting(String(g)),
      (e) => setGreeting(`(no host method: ${e.code})`),
    );
  }, [app]);

  // A method the host may call. Other apps may not, unless you add allow: "*" or a list.
  useGraftMethod("app.ping", () => "pong");

  // Data lives in the host's storage, in this app's private domain.
  const [saved, save, { loading }] = useStorageFile("app", "note.txt");
  const [note, setNote] = useState("");
  useEffect(() => setNote(saved ?? ""), [saved]);

  return (
    <>
      <h1>{{title}}</h1>
      <p id="greeting">{greeting}</p>
      <textarea id="note" rows={4} cols={40} placeholder="Saved in this app's storage domain" disabled={loading} value={note} onChange={(e) => setNote(e.target.value)} />
      <button id="save" onClick={() => void save(note)}>Save</button>
    </>
  );
}
