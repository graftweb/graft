// React Router 8 in Framework mode (SPA): the same pages and controls as the other test apps (../vite/src/shared).
import { Link, Links, Meta, Outlet, Scripts, ScrollRestoration, useLocation, useNavigate } from "react-router";
import type { ReactNode } from "react";

export function Layout({ children }: { children: ReactNode }) {
  return (
    <html>
      <head>
        <meta charSet="utf-8" />
        <title>app</title>
        <style>{"body{font:14px system-ui;margin:8px} nav a,nav button{margin-right:6px} .tall{height:3000px;background:linear-gradient(#fff,#ccd)}"}</style>
        <Meta />
        <Links />
      </head>
      <body>
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  const loc = useLocation();
  const nav = useNavigate();
  return (
    <>
      <nav>
        <Link id="to-home" to="/">home</Link>
        <Link id="to-a" to="/a">a</Link>
        <Link id="to-b" to="/b">b</Link>
        <Link id="to-item" to="/items/2?tab=x">item2</Link>
        <Link id="to-guard" to="/guard">guard</Link>
        <Link id="to-long" to="/long">long</Link>
        <button id="back" onClick={() => nav(-1)}>back</button>
        <button id="replace-b" onClick={() => nav("/b", { replace: true })}>replace b</button>
      </nav>
      <p id="where">{loc.pathname + loc.search + loc.hash}</p>
      <Outlet />
    </>
  );
}

export function HydrateFallback() {
  return <p>loading</p>;
}
