import type { Config } from "@react-router/dev/config";
// SPA mode: one index.html, every route rendered in the browser (deep links need the fallback).
export default { ssr: false } satisfies Config;
