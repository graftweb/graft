import { connect } from "@graftweb/app";

// "standalone": opened outside a host (vite without /__graft/dev), run with a local stand-in.
const app = await connect({ fallback: "standalone" });
const $ = (id: string) => document.getElementById(id)!;

// A host method (in development: graft.dev.ts).
const greeting = await app.call("host", "demo.greet", app.context.appId).catch((e) => `(no host method: ${e.code})`);
$("greeting").textContent = String(greeting);

// A method the host may call. Other apps may not, unless you add allow: "*" or a list.
app.expose("app.ping", () => "pong");

// Data lives in the host's storage, in this app's private domain.
const note = (await app.storage.app()).file("note.txt");
if (await note.exists()) ($("note") as HTMLTextAreaElement).value = await note.readText();
$("save").onclick = () => note.writeText(($("note") as HTMLTextAreaElement).value);

// Registered everything: let the host deliver calls.
app.ready();
