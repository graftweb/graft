"use client";
import { useEffect } from "react";
import { useParams, usePathname } from "next/navigation";

export default function ProductsPage() {
  const params = useParams();
  const pathname = usePathname();
  useEffect(() => { const L = (window.__lab ??= { adapter: null, events: [], mounts: 0, frames: [], block: false, pageMounts: 0 }); L.pageMounts = (L.pageMounts ?? 0) + 1; }, []);
  useEffect(() => { if (window.__lab) window.__lab.params = { params: JSON.stringify(params), pathname }; });
  return <p id="page">page {JSON.stringify(params)} {pathname}</p>;
}
