import React from "react";
import { createRoot } from "react-dom/client";
import { createRouter, createRootRoute, createRoute, RouterProvider, Link, Outlet, useLocation, useRouter, useBlocker, useNavigate } from "@tanstack/react-router";
import { Nav, Where, Long } from "../shared/react-views.jsx";
const L = ({ to, id, children }) => { const u = new URL(to, "http://x"); return <Link id={id} to={u.pathname} search={Object.fromEntries(u.searchParams)}>{children}</Link>; };
function Root() {
  const loc = useLocation(); const router = useRouter(); const nav = useNavigate();
  return (<>
    <Nav Link={L} back={() => router.history.back()} replaceB={() => nav({ to: "/b", replace: true })} />
    <Where loc={loc.pathname + (loc.searchStr || "") + (loc.hash ? "#" + loc.hash : "")} />
    <Outlet />
  </>);
}
function Guard() { useBlocker({ shouldBlockFn: () => !window.__allow, withResolver: false }); return <p id="guard">guarded</p>; }
const rootRoute = createRootRoute({ component: Root });
const mk = (path, component) => createRoute({ getParentRoute: () => rootRoute, path, component });
const routeTree = rootRoute.addChildren([mk("/", () => <p>home</p>), mk("/a", () => <p>a</p>), mk("/b", () => <p>b</p>), mk("/items/$id", () => <p>item</p>), mk("/guard", Guard), mk("/long", () => <Long Link={L} />)]);
const router = createRouter({ routeTree, scrollRestoration: true });
createRoot(document.getElementById("root")).render(<RouterProvider router={router} />);
