import React from "react";
import { createRoot } from "react-dom/client";
import { Nav, Where, Long } from "./react-views.jsx";
export function start(RR, { scroll = true } = {}) {
  const { createBrowserRouter, RouterProvider, Link, useLocation, useNavigate, useBlocker, Outlet, ScrollRestoration, useParams } = RR;
  function Layout() {
    const loc = useLocation();
    const nav = useNavigate();
    return (<>
      <Nav Link={Link} back={() => nav(-1)} replaceB={() => nav("/b", { replace: true })} />
      <Where loc={loc.pathname + loc.search + loc.hash} />
      <Outlet />
      {scroll && ScrollRestoration ? <ScrollRestoration /> : null}
    </>);
  }
  function Guard() {
    const b = useBlocker(() => !window.__allow);
    window.__blocker = b.state;
    return <p id="guard">guarded: {b.state}</p>;
  }
  function Item() { const p = useParams(); return <p id="item">item {p.id}</p>; }
  const router = createBrowserRouter([{ path: "/", element: <Layout />, children: [
    { index: true, element: <p>home</p> }, { path: "a", element: <p>a</p> }, { path: "b", element: <p>b</p> },
    { path: "items/:id", element: <Item /> }, { path: "guard", element: <Guard /> }, { path: "long", element: <Long Link={Link} /> },
  ] }]);
  createRoot(document.getElementById("root")).render(<RouterProvider router={router} />);
}
