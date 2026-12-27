// The lab state every host page exposes to the tests.
export function lab() {
  const w = window;
  if (!w.__lab) {
    w.__lab = { adapter: null, events: [], mounts: 0, frames: [], block: false };
  }
  return w.__lab;
}

/** Record one adapter listen() callback. */
export function record(loc, kind) {
  lab().events.push({ kind, url: loc.pathname + loc.search + loc.hash, state: loc.state ?? null });
}

/** Tag the page's iframe once: a new element means the page component was mounted again. */
export function tagFrame(el) {
  if (!el || el.__labTag) return;
  el.__labTag = Math.random().toString(36).slice(2);
  lab().frames.push(el.__labTag);
}

export const splitLocation = (l = window.location) => ({ pathname: l.pathname, search: l.search, hash: l.hash });
