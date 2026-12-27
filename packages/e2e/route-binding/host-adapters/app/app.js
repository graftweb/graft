// A bound app without a router or an SDK: links push with history.pushState, popstate shows the entry.
const show = () => {
  document.getElementById("where").textContent = location.pathname + location.search + location.hash;
  document.getElementById("state").textContent = JSON.stringify(history.state);
  document.getElementById("len").textContent = String(history.length);
};
document.addEventListener("click", (e) => {
  const a = e.target.closest("a[href]");
  if (a) {
    e.preventDefault();
    history.pushState({ n: a.id }, "", a.getAttribute("href"));
    show();
  }
  if (e.target.id === "replace") {
    history.replaceState({ n: "replace" }, "", "/r");
    show();
  }
  if (e.target.id === "back") history.back();
});
addEventListener("popstate", show);
show();
