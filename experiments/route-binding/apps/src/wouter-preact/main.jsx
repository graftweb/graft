import { render } from "preact";
import { Link, Route, Switch, useLocation, useSearch } from "wouter-preact";
function Shell() {
  const [loc, nav] = useLocation(); const search = useSearch();
  return (<>
    <nav><Link id="to-home" href="/">home</Link><Link id="to-a" href="/a">a</Link><Link id="to-b" href="/b">b</Link><Link id="to-item" href="/items/2?tab=x">item2</Link><Link id="to-guard" href="/guard">guard</Link><Link id="to-long" href="/long">long</Link>
      <button id="back" onClick={() => history.back()}>back</button><button id="replace-b" onClick={() => nav("/b", { replace: true })}>replace b</button></nav>
    <p id="where">{loc + (search ? "?" + search : "")}</p>
    <Switch><Route path="/long"><div><div class="tall" /><Link id="long-to-a" href="/a">a</Link></div></Route><Route>{(p) => <p>page</p>}</Route></Switch>
  </>);
}
render(<Shell />, document.getElementById("root"));
