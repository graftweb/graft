// A test app on the bare History API: its own little router (links and buttons pushState; popstate renders), and
// window.probe for the tests to drive it and read what it saw.
const where = document.getElementById("where");
const stateEl = document.getElementById("state");
const pops = [];
const route = () => location.pathname + location.search + location.hash;
const render = () => {
  where.textContent = route();
  stateEl.textContent = JSON.stringify(history.state);
};
const push = (url, state = { at: url }) => { history.pushState(state, "", url); render(); };
const replace = (url, state = { at: url }) => { history.replaceState(state, "", url); render(); };
addEventListener("popstate", (e) => { pops.push({ route: route(), state: e.state }); render(); });
addEventListener("hashchange", render);
document.addEventListener("click", (e) => {
  const a = e.target.closest("a[href]");
  if (!a || new URL(a.href).origin !== location.origin) return;
  e.preventDefault();
  push(new URL(a.href).pathname);
});
document.getElementById("push-a").onclick = () => push("/a");
document.getElementById("push-b").onclick = () => push("/b");
document.getElementById("back").onclick = () => history.back();
window.probe = {
  push, replace, route, pops,
  go: (n) => history.go(n),
  back: () => history.back(),
  state: () => history.state,
  length: () => history.length,
  /** n pushes in one task. */
  burst: (n, prefix = "/n/") => { for (let i = 1; i <= n; i++) history.pushState({ i }, "", prefix + i); render(); },
  shim: () => (globalThis.__graftHistory ? { bound: globalThis.__graftHistory.bound, index: globalThis.__graftHistory.index, length: globalThis.__graftHistory.length } : null),
};
render();
