import React from "react";
export function Nav({ Link, back, replaceB }) {
  return (
    <nav>
      <Link id="to-home" to="/">home</Link>
      <Link id="to-a" to="/a">a</Link>
      <Link id="to-b" to="/b">b</Link>
      <Link id="to-item" to="/items/2?tab=x">item2</Link>
      <Link id="to-guard" to="/guard">guard</Link>
      <Link id="to-long" to="/long">long</Link>
      <button id="back" onClick={back}>back</button>
      <button id="replace-b" onClick={replaceB}>replace b</button>
    </nav>
  );
}
export function Where({ loc, extra }) {
  return <p id="where">{loc}</p>;
}
export function Long({ Link }) {
  return (<div><div className="tall" /><Link id="long-to-a" to="/a">a (bottom)</Link></div>);
}
