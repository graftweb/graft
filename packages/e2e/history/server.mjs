// A test server for joint session history experiments (see README.md): the host page on http://localhost:<port>,
// the app pages on http://127.0.0.1:<port>, so the app frame is cross-site, as Graft's runtime origins are.
import { createServer } from "node:http";

const port = Number(process.env.PORT ?? 4410);
const H = "http://localhost:" + port;
const A = "http://127.0.0.1:" + port;

// The host: logs its own history events and every message of the app frame in window.HL; mount()/unmount() the frame.
function hostMain(A) {
  window.HL = [];
  const at = () => location.pathname + location.search + location.hash;
  const log = (e) => HL.push({ ...e, at: at(), hlen: history.length, ts: performance.now() });
  addEventListener("popstate", (e) => { log({ t: "host-popstate", state: e.state }); window.onHostPop?.(e); });
  addEventListener("hashchange", () => log({ t: "host-hashchange" }));
  addEventListener("pageshow", (e) => log({ t: "host-pageshow", persisted: e.persisted }));
  addEventListener("message", (e) => {
    if (e.origin !== A) return;
    HL.push({ ...e.data, from: "app", ts: performance.now() });
    window.onAppMessage?.(e.data);
  });
  window.SANDBOX = "allow-scripts allow-same-origin allow-forms";
  window.mount = (path, sandbox = window.SANDBOX) => {
    const f = document.createElement("iframe");
    f.id = "app";
    f.name = "graft:app";
    f.setAttribute("sandbox", sandbox);
    f.src = A + path;
    f.style.cssText = "width:640px;height:240px";
    document.body.append(f);
  };
  window.unmount = () => document.getElementById("app")?.remove();
  window.post = (m) => document.getElementById("app").contentWindow.postMessage(m, A);
  // Host-owned history on a user gesture in the app: the app asks (an "ask" message from its #ask button), the host
  // pushState()s after window.askDelay ms and the app replaceState()s.
  window.askDelay = 0;
  addEventListener("message", (e) => {
    if (e.origin !== A || e.data?.t !== "ask") return;
    setTimeout(() => {
      history.pushState({ route: e.data.route }, "", "/h/asked" + location.search);
      log({ t: "host-pushed" });
      window.post({ type: "route", route: e.data.route, state: null });
    }, window.askDelay);
  });
  document.getElementById("hpush").onclick = () => { history.pushState({ host: "gesture" }, "", "/h/gesture" + location.search); log({ t: "host-pushed" }); };
  window.hostLoads = Number(sessionStorage.getItem("hostLoads") ?? "0") + 1;
  sessionStorage.setItem("hostLoads", String(window.hostLoads));
  const q = new URLSearchParams(location.search);
  if (q.has("app")) window.mount(q.get("app"), q.get("sandbox") ?? undefined);
}

// The app: reports load, popstate, hashchange, pageshow/pagehide and Navigation API navigate events to the host.
// sessionStorage "mode" picks what its navigate listener does: "intercept", "prevent", or "redirect" (prevent a push,
// then replaceState to its destination: a same-document replace in place of the push).
// On a "route" message (sent by the host on its popstate) it replaceStates and dispatches a synthetic PopStateEvent.
function appMain() {
  const doc = Math.random().toString(36).slice(2, 8);
  const where = () => location.pathname + location.search + location.hash;
  const send = (e) => {
    const m = { ...e, doc, url: where(), hlen: history.length };
    (window.AL ||= []).push(m);
    parent.postMessage(m, "*");
  };
  window.send = send;
  // A user gesture in the app: #push pushState()s in the frame; #ask asks the host to push (hostMain).
  // (After a moment: safaridriver's click waits for a navigation it sees start, and never sees this one end.)
  document.getElementById("push").onclick = () => setTimeout(() => { history.pushState({ g: 1 }, "", "/a/gesture"); send({ t: "pushed" }); }, 100);
  document.getElementById("ask").onclick = () => send({ t: "ask", route: "/a/asked" });
  if (location.pathname === "/__graft/init") {
    send({ t: "init" });
    const to = new URLSearchParams(location.search).get("to") ?? "/";
    setTimeout(() => location.replace(to), 50);
  } else {
    if (location.pathname.startsWith("/c/") && !sessionStorage.getItem("cold:" + location.pathname)) {
      sessionStorage.setItem("cold:" + location.pathname, "1");
      send({ t: "cold" });
      setTimeout(() => location.reload(), 50);
    }
    send({ t: "load", nav: performance.getEntriesByType("navigation")[0]?.type ?? null, hasNavigation: "navigation" in window });
  }
  addEventListener("popstate", (e) => send({ t: "popstate", state: e.state, trusted: e.isTrusted }));
  addEventListener("hashchange", () => send({ t: "hashchange" }));
  addEventListener("pageshow", (e) => send({ t: "pageshow", persisted: e.persisted }));
  addEventListener("pagehide", (e) => send({ t: "pagehide", persisted: e.persisted }));
  addEventListener("message", (e) => {
    const m = e.data;
    if (m?.type !== "route") return;
    history.replaceState(m.state ?? null, "", m.route);
    dispatchEvent(new PopStateEvent("popstate", { state: m.state ?? null }));
    send({ t: "routed", route: m.route });
  });
  if (window.navigation) {
    navigation.addEventListener("navigate", (e) => {
      const u = new URL(e.destination.url);
      const r = {
        t: "navigate", type: e.navigationType, dest: u.pathname + u.search + u.hash, hashChange: e.hashChange,
        canIntercept: e.canIntercept, cancelable: e.cancelable, userInitiated: e.userInitiated, form: !!e.formData,
      };
      const mode = sessionStorage.getItem("mode");
      try {
        if (mode === "intercept" && e.canIntercept) {
          e.intercept({ handler: async () => {} });
          r.did = "intercept";
        } else if (mode === "prevent" && e.cancelable) {
          e.preventDefault();
          r.did = "prevent";
        } else if (mode === "redirect" && e.cancelable && e.navigationType === "push" && u.origin === location.origin) {
          e.preventDefault();
          history.replaceState(null, "", u.pathname + u.search + u.hash);
          r.did = "redirect";
        }
      } catch (err) {
        r.error = String(err);
      }
      send(r);
    });
  }
}

const page = (title, body, script) =>
  '<!doctype html><meta charset="utf-8"><title>' + title + "</title><body>" + body + "<script>" + script + "</script></body>";
const appBody =
  '<p>app</p><a id="hash" href="#x">#x</a> <a id="link" href="/a/linked">/a/linked</a> ' +
  '<form id="form" action="/a/form" method="get"><input name="q" value="1"><button id="submit">submit</button></form>' +
  '<button id="push">pushState</button> <button id="ask">ask the host</button>';

createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const html = (s) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
    res.end(s);
  };
  if (url.pathname === "/favicon.ico") {
    res.writeHead(404);
    return res.end();
  }
  if ((req.headers.host ?? "").startsWith("127.0.0.1")) return html(page("app", appBody, "(" + appMain + ")()"));
  if (url.pathname === "/start" || url.pathname === "/elsewhere") return html(page(url.pathname.slice(1), "<p>" + url.pathname + "</p>", ""));
  return html(page("host", '<h1>host</h1><button id="hpush">pushState</button>', "(" + hostMain + ")(" + JSON.stringify(A) + ")"));
}).listen(port, () => console.log("history experiments: host " + H + ", app " + A));
