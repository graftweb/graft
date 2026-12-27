"use client";
import { createContext, Suspense, useContext, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { GraftApp, GraftHostProvider, useNextHistoryAdapter } from "@graftweb/react/host";
import { APPS, record, startHost } from "@rb";

const Adapter = createContext(null);
/** The page's adapter, for the bound app of a layout below. */
export const useAdapter = () => useContext(Adapter);

function Bound({ host, children }) {
  const adapter = useNextHistoryAdapter({ pathname: usePathname(), searchParams: useSearchParams() });
  useEffect(() => adapter.listen(record), [adapter]);
  return (
    <GraftHostProvider host={host}>
      <Adapter.Provider value={adapter}>
        <main>{children}</main>
        <aside>
          <GraftApp appId={APPS.panel} title="panel" bind={{ param: "panel", adapter }} style={{ height: 160 }} />
        </aside>
      </Adapter.Provider>
    </GraftHostProvider>
  );
}

export function Shell({ children }) {
  const [host, setHost] = useState(null);
  useEffect(() => {
    startHost().then(setHost);
  }, []);
  return (
    <>
      <nav>
        <Link id="host-link" href="/products/9" prefetch={false}>host link</Link> <Link id="leave" href="/other" prefetch={false}>leave</Link>
      </nav>
      {host ? (
        <Suspense>
          <Bound host={host}>{children}</Bound>
        </Suspense>
      ) : null}
    </>
  );
}
