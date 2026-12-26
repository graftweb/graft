// A plain location.hash router: links are <a href="#/x">, navigation is location.hash = ...
const root = document.getElementById("root");
const cur = () => location.hash.slice(1) || "/";
root.innerHTML = '<nav><a id="to-home" href="#/">home</a><a id="to-a" href="#/a">a</a><a id="to-b" href="#/b">b</a><a id="to-item" href="#/items/2?tab=x">item2</a><a id="to-guard" href="#/guard">guard</a><a id="to-long" href="#/long">long</a>' +
  '<button id="back">back</button><button id="replace-b">replace b</button><button id="assign-a">location.hash=a</button></nav><p id="where"></p><div id="view"></div>';
const render = () => { document.getElementById("where").textContent = cur(); document.getElementById("view").innerHTML = cur() === "/long" ? '<div class="tall"></div><a id="long-to-a" href="#/a">a</a>' : "<p>page</p>"; };
addEventListener("hashchange", render);
document.getElementById("back").onclick = () => history.back();
document.getElementById("replace-b").onclick = () => { location.replace("#/b"); };
document.getElementById("assign-a").onclick = () => { location.hash = "/a"; };
render();
