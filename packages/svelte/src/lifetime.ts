import { onDestroy } from "svelte";

/** Run off when the component being initialized is destroyed; outside a component, do nothing. */
export function untilDestroyed(off: () => void): () => void {
  try {
    onDestroy(off);
  } catch {
    // not called during a component's initialization: the caller keeps off
  }
  return off;
}
