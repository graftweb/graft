"use client";
import { useEffect } from "react";
import { GraftApp } from "@graftweb/react/host";
import { APPS, rb } from "@rb";
import { useAdapter } from "../shell.jsx";

// The bound app is in the layout: a page under [[...path]] would be mounted again by each host <Link>.
export default function ProductsLayout({ children }) {
  const adapter = useAdapter();
  useEffect(() => {
    rb().mounts++;
  }, []);
  return (
    <>
      <GraftApp appId={APPS.products} keepAlive title="products" bind={{ path: "/products", adapter, hostParams: ["lang"] }} style={{ height: 160 }} />
      {children}
    </>
  );
}
