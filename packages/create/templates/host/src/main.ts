import { createHost } from "@graftweb/host";
import { runtimeOrigin } from "virtual:graft/runtime";

const $ = (id: string) => document.getElementById(id)!;
const log = (line: string) => ($("log").textContent += line + "\n");

// In development, the runtime origin is this dev server (graftRuntime() in vite.config.ts). After build,
// runtimeOrigin is undefined and createHost uses the public one: pass your own deployment's in production.
const host = await createHost({ name: "{{title}}", ...(runtimeOrigin ? { runtime: { origin: runtimeOrigin } } : {}) });

// A method apps may call; ctx.caller says which app called (written by the host, not the app).
host.expose("demo.greet", (name: string, ctx) => {
  log(`demo.greet from ${ctx.caller.kind === "app" ? ctx.caller.appId : ctx.caller.kind}`);
  return `Hello, ${name}!`;
});

// Install the app in app/ from its files (a .graft file, a URL or a directory works too), then mount it.
const files = import.meta.glob<string>("../app/*", { query: "?raw", import: "default", eager: true });
const installed = await host.apps.install({ files: Object.fromEntries(Object.entries(files).map(([path, text]) => [path.slice("../app/".length), text])) });
log(`installed ${installed.appId} ${installed.activeVersion}`);

const app = host.mount(installed.appId, $("slot"), { params: { name: "{{title}}" } });
app.on("state", (state) => ($("status").textContent = state));
await app.ready;
const ping = $("ping") as HTMLButtonElement;
ping.disabled = false;
ping.onclick = async () => log(`app.ping → ${await app.call("app.ping")}`);
