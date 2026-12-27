"use client";
import { Suspense, useEffect, useRef } from "react";
import Link from "next/link";
import { useNextHistoryAdapter } from "./adapter.js";

function lab() {
  return (window.__lab ??= { adapter: null, events: [], mounts: 0, frames: [], block: false, pageMounts: 0 });
}

function Binder() {
  const adapter = useNextHistoryAdapter();
  useEffect(() => {
    const L = lab();
    L.adapter = adapter;
    return adapter.listen((loc, kind) => L.events.push({ kind, url: loc.pathname + loc.search + loc.hash, state: loc.state ?? null }));
  }, [adapter]);
  return null;
}

export default function ProductsLayout({ children }) {
  const el = useRef(null);
  useEffect(() => {
    const L = lab();
    L.mounts++;
    if (!el.current.__labTag) { el.current.__labTag = Math.random().toString(36).slice(2); L.frames.push(el.current.__labTag); }
  }, []);
  return (
    <>
      <nav><Link id="host-link" href="/products/9" prefetch={false}>host link</Link></nav>
      <Suspense><Binder /></Suspense>
      <iframe ref={el} srcDoc="<p>app frame</p>" />
      {children}
    </>
  );
}
