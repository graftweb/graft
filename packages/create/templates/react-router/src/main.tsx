import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router";
import { GraftProvider } from "@graftweb/react/app";
import { Layout } from "./Layout";
import { Home } from "./routes/Home";
import { Item } from "./routes/Item";
import { NotFound } from "./routes/NotFound";
import "./index.css";

// A plain data router: when a host binds the app (graft.json: routing.bindable), its routes are
// entries of the host page, so back and forward, reloads and links reach them. Nothing to change here.
const router = createBrowserRouter([
  {
    path: "/",
    Component: Layout,
    children: [
      { index: true, Component: Home },
      { path: "items/:id", Component: Item },
      { path: "*", Component: NotFound },
    ],
  },
]);

// GraftProvider connects, renders the router, then calls app.ready(): what the routes register is in place by then.
// "standalone": opened outside a host (vite without /__graft/dev), run with a local stand-in.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <GraftProvider options={{ fallback: "standalone" }} fallback={<p className="p-6">Connecting…</p>}>
      <RouterProvider router={router} />
    </GraftProvider>
  </StrictMode>,
);
