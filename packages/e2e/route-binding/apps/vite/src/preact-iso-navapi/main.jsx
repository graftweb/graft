import { render } from "preact";
import { LocationProvider, Router, Route, useLocation } from "preact-iso/router/navigation-api";
function Shell() {
  const loc = useLocation();
  return (<>
    <nav><a id="to-home" href="/">home</a><a id="to-a" href="/a">a</a><a id="to-b" href="/b">b</a><a id="to-item" href="/items/2?tab=x">item2</a><a id="to-guard" href="/guard">guard</a><a id="to-long" href="/long">long</a>
      <button id="back" onClick={() => history.back()}>back</button><button id="replace-b" onClick={() => navigation.navigate("/b", { history: "replace" })}>replace b</button></nav>
    <p id="where">{loc.url}</p>
    <Router><Route path="/" component={() => <p>home</p>} /><Route path="/a" component={() => <p>a</p>} /><Route path="/b" component={() => <p>b</p>} />
      <Route path="/items/:id" component={() => <p>item</p>} /><Route path="/guard" component={() => <p>guard</p>} /><Route path="/long" component={() => <div><div class="tall" /><a id="long-to-a" href="/a">a</a></div>} /></Router>
  </>);
}
render(<LocationProvider><Shell /></LocationProvider>, document.getElementById("root"));
