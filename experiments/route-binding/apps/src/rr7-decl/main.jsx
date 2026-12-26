import React from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Routes, Route, Link, useLocation, useNavigate } from "rr7";
import { Nav, Where, Long } from "../shared/react-views.jsx";
function App() {
  const loc = useLocation(); const nav = useNavigate();
  return (<>
    <Nav Link={Link} back={() => nav(-1)} replaceB={() => nav("/b", { replace: true })} />
    <Where loc={loc.pathname + loc.search + loc.hash} />
    <Routes><Route path="/" element={<p>home</p>} /><Route path="/a" element={<p>a</p>} /><Route path="/b" element={<p>b</p>} />
      <Route path="/items/:id" element={<p>item</p>} /><Route path="/guard" element={<p>guard (no blocker in declarative mode)</p>} /><Route path="/long" element={<Long Link={Link} />} /></Routes>
  </>);
}
createRoot(document.getElementById("root")).render(<BrowserRouter><App /></BrowserRouter>);
