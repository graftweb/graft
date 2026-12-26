import { render } from "solid-js/web";
import { Router, Route, A, useLocation, useNavigate, useBeforeLeave } from "@solidjs/router";
function Layout(props) {
  const loc = useLocation(); const nav = useNavigate();
  return (<>
    <nav><A id="to-home" href="/">home</A><A id="to-a" href="/a">a</A><A id="to-b" href="/b">b</A><A id="to-item" href="/items/2?tab=x">item2</A><A id="to-guard" href="/guard">guard</A><A id="to-long" href="/long">long</A>
      <button id="back" onClick={() => nav(-1)}>back</button><button id="replace-b" onClick={() => nav("/b", { replace: true })}>replace b</button></nav>
    <p id="where">{loc.pathname + loc.search + loc.hash}</p>{props.children}</>);
}
function Guard() { useBeforeLeave((e) => { if (!window.__allow) e.preventDefault(); }); return <p id="guard">guarded</p>; }
render(() => (<Router root={Layout}><Route path="/" component={() => <p>home</p>} /><Route path="/a" component={() => <p>a</p>} /><Route path="/b" component={() => <p>b</p>} />
  <Route path="/items/:id" component={() => <p>item</p>} /><Route path="/guard" component={Guard} /><Route path="/long" component={() => <div><div class="tall" /><A id="long-to-a" href="/a">a</A></div>} /></Router>), document.getElementById("root"));
