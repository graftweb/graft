import { createRoot } from "react-dom/client";
import { StrictMode, useEffect } from "react";
import { BrowserRouter, Routes, Route, Link, Outlet, useLocation, useNavigate, useNavigationType, useOutletContext, createBrowserRouter, RouterProvider, useBlocker } from "react-router";
import { GraftApp, GraftHostProvider, useHostHistoryAdapter } from "@graftweb/react/host";
import { APPS, rb, record, startHost } from "@rb";

/** One adapter for the page's bindings, over the router's hooks. */
function useAdapter(basename) {
  const adapter = useHostHistoryAdapter({ location: useLocation(), navigationType: useNavigationType(), navigate: useNavigate(), basename });
  useEffect(() => adapter.listen(record), [adapter]);
  return adapter;
}

function Products({ adapter, basename }) {
  useEffect(() => {
    rb().mounts++;
  }, []);
  return <GraftApp appId={APPS.products} keepAlive title="products" bind={{ path: basename + "/products", adapter, hostParams: ["lang"] }} style={{ height: 160 }} />;
}

function Shell({ adapter, children }) {
  return (
    <>
      <nav>
        <Link id="host-link" to="/products/9">host link</Link> <Link id="leave" to="/other">leave</Link>
      </nav>
      <main>{children}</main>
      <aside>
        <GraftApp appId={APPS.panel} title="panel" bind={{ param: "panel", adapter }} style={{ height: 160 }} />
      </aside>
    </>
  );
}

function Declarative() {
  const adapter = useAdapter("/decl");
  return (
    <Shell adapter={adapter}>
      <Routes>
        <Route path="/products/*" element={<Products adapter={adapter} basename="/decl" />} />
        <Route path="*" element={<p>other</p>} />
      </Routes>
    </Shell>
  );
}

function DataLayout() {
  const adapter = useAdapter("/data");
  const blocker = useBlocker(({ historyAction }) => rb().block && historyAction === "POP");
  useEffect(() => {
    if (blocker.state === "blocked") {
      rb().blocked++;
      blocker.reset();
    }
  }, [blocker]);
  return (
    <Shell adapter={adapter}>
      <Outlet context={adapter} />
    </Shell>
  );
}
function DataProducts() {
  return <Products adapter={useOutletContext()} basename="/data" />;
}

const host = await startHost();
const root = createRoot(document.getElementById("root"));
if (location.pathname.startsWith("/decl")) {
  root.render(
    <StrictMode>
      <GraftHostProvider host={host}>
        <BrowserRouter basename="/decl">
          <Declarative />
        </BrowserRouter>
      </GraftHostProvider>
    </StrictMode>,
  );
} else {
  const router = createBrowserRouter(
    [{ path: "/", element: <DataLayout />, children: [{ path: "products/*", element: <DataProducts /> }, { path: "*", element: <p>other</p> }] }],
    { basename: "/data" },
  );
  root.render(
    <StrictMode>
      <GraftHostProvider host={host}>
        <RouterProvider router={router} />
      </GraftHostProvider>
    </StrictMode>,
  );
}
