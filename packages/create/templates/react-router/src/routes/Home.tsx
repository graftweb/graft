import { useEffect, useState } from "react";
import { useGraft, useStorageFile } from "@graftweb/react/app";

export function Home() {
  const app = useGraft();

  // A host method (in development: graft.dev.ts).
  const [greeting, setGreeting] = useState("Connecting…");
  useEffect(() => {
    app.call("host", "demo.greet", app.context.appId).then(
      (g) => setGreeting(String(g)),
      (e) => setGreeting(`(no host method: ${e.code})`),
    );
  }, [app]);

  // Data lives in the host's storage, in this app's private domain.
  const [saved, save, { loading }] = useStorageFile("app", "note.txt");
  const [note, setNote] = useState("");
  useEffect(() => setNote(saved ?? ""), [saved]);

  return (
    <div className="flex max-w-xl flex-col gap-3">
      <h1 className="text-2xl font-semibold">{{title}}</h1>
      <p id="greeting">{greeting}</p>
      <textarea
        id="note"
        rows={4}
        className="rounded border border-neutral-300 bg-transparent p-2 dark:border-neutral-700"
        placeholder="Saved in this app's storage domain"
        disabled={loading}
        value={note}
        onChange={(e) => setNote(e.target.value)}
      />
      <button id="save" className="self-start rounded bg-neutral-900 px-4 py-1.5 text-white dark:bg-white dark:text-neutral-900" onClick={() => void save(note)}>
        Save
      </button>
    </div>
  );
}
