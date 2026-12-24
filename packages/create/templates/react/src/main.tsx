import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { GraftProvider } from "@graftweb/react/app";
import { App } from "./App";

// GraftProvider connects, renders App, then calls app.ready(): what App registers is in place by then.
// "standalone": opened outside a host (vite without /__graft/dev), run with a local stand-in.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <GraftProvider options={{ fallback: "standalone" }} fallback={<p>Connecting…</p>}>
      <App />
    </GraftProvider>
  </StrictMode>,
);
