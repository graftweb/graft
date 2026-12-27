"use client";
import Link from "next/link";
import { Suspense } from "react";
import { usePathname, useSearchParams, useRouter } from "next/navigation";
function Where() { const p = usePathname(); const s = useSearchParams().toString(); return <p id="where">{p + (s ? "?" + s : "")}</p>; }
export default function Nav() {
  const r = useRouter();
  return (<><nav><Link id="to-home" href="/">home</Link> <Link id="to-a" href="/a">a</Link> <Link id="to-b" href="/b">b</Link> <Link id="to-item" href="/items/2?tab=x">item2</Link> <Link id="to-long" href="/long">long</Link>
    <button id="back" onClick={() => r.back()}>back</button><button id="replace-b" onClick={() => r.replace("/b")}>replace b</button></nav>
    <Suspense fallback={<p id="where">?</p>}><Where /></Suspense></>);
}
