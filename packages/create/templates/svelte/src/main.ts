import { mount } from "svelte";
import { connect } from "@graftweb/app";
import { graftContext } from "@graftweb/svelte/app";
import App from "./App.svelte";

// "standalone": opened outside a host (vite without /__graft/dev), run with a local stand-in.
const app = await connect({ fallback: "standalone" });
mount(App, { target: document.getElementById("app")!, context: graftContext(app) });
// Mounted: what App registered is in place, let the host deliver calls.
app.ready();
