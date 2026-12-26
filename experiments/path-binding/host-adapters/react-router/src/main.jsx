import { createRoot } from "react-dom/client";
import { StrictMode, useEffect, useRef } from "react";
import { BrowserRouter, Routes, Route, Link, useLocation, useNavigate, useNavigationType, createBrowserRouter, RouterProvider, useBlocker } from "react-router";
import { useHostHistoryAdapter, useLabAdapter } from "./adapter.js";
import { lab, tagFrame } from "@lab";

function Frame() {
  const el = useRef(null);
  useEffect(() => { lab().mounts++; tagFrame(el.current); }, []);
  return <iframe ref={el} srcDoc="<p>app frame</p>" />;
}

function ProductsPage({ basename, blocker }) {
  const adapter = useHostHistoryAdapter({ location: useLocation(), navigationType: useNavigationType(), navigate: useNavigate(), basename });
  useLabAdapter(adapter);
  if (blocker) {
    const b = useBlocker(() => lab().block);
    useEffect(() => { lab().blocker = b.state; if (b.state === "blocked") { lab().blockedOnce = true; b.reset(); } }, [b.state]);
  }
  return <Frame />;
}

function Nav() {
  return <nav><Link id="host-link" to="/products/9">host link</Link> <Link id="leave" to="/other">leave</Link></nav>;
}

const decl = location.pathname.startsWith("/decl");
const root = createRoot(document.getElementById("root"));
if (decl) {
  root.render(
    <StrictMode>
      <BrowserRouter basename="/decl">
        <Nav />
        <Routes>
          <Route path="/products/*" element={<ProductsPage basename="/decl" />} />
          <Route path="*" element={<p>other</p>} />
        </Routes>
      </BrowserRouter>
    </StrictMode>,
  );
} else {
  const Layout = ({ children }) => <><Nav />{children}</>;
  const router = createBrowserRouter(
    [
      { path: "/products/*", element: <Layout><ProductsPage basename="/data" blocker /></Layout> },
      { path: "*", element: <Layout><p>other</p></Layout> },
    ],
    { basename: "/data" },
  );
  root.render(<StrictMode><RouterProvider router={router} /></StrictMode>);
}
