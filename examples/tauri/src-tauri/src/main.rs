//! A Graft runtime without a service worker (docs/design/01 §10.2): a Tauri custom protocol serves each app's package
//! from memory, every app on an origin of its own (graft://<key>/ on macOS and Linux), with the same routing rules
//! and response headers as the service worker. The page in dist/ checks the isolation and routing and reports back.

mod routes;

use routes::{decode_path, resolve_route, CompiledRoutes, RouteResult};
use std::collections::HashMap;
use std::sync::Arc;
use tauri::http::{header, Request, Response, StatusCode};

struct Package {
    files: HashMap<String, (Vec<u8>, &'static str)>,
    routes: CompiledRoutes,
    csp: String,
}

/// The demo apps; a real host hands packages over from its registry (sys:packages).
fn demo_packages() -> HashMap<String, Package> {
    let app = |name: &str| -> Vec<u8> {
        format!(
            r#"<!doctype html><meta charset="utf-8"><title>{name}</title><script src="/app.js"></script>"#
        )
        .into_bytes()
    };
    let script = br#"
      const me = location.host;
      localStorage.setItem("who", me);
      let sibling = "blocked";
      try { for (const f of parent.frames) if (f !== window) sibling = "read " + f.document.title; } catch (e) { sibling = "blocked: " + e.name; }
      // The host answers the report with a MessagePort, as the router's welcome does; the app answers on it.
      addEventListener("message", (e) => {
        if (e.source === parent && e.ports[0]) e.ports[0].postMessage({ port: "ok from " + me });
      });
      fetch("/missing.js").then((r) => parent.postMessage({
        origin: location.origin, host: me, path: location.pathname, who: localStorage.getItem("who"),
        sibling, missing: r.status,
      }, "*"));
    "#
    .to_vec();
    let spa: CompiledRoutes = serde_json::from_value(serde_json::json!({
        "mode": "spa", "fallback": "/index.html", "exclude": ["^/assets(?:/.*)?$"], "cleanUrls": true, "trailingSlash": "auto", "rewrites": []
    }))
    .unwrap();
    let mut out = HashMap::new();
    for key in ["appa", "appb"] {
        let mut files = HashMap::new();
        files.insert("/index.html".to_string(), (app(key), "text/html; charset=utf-8"));
        files.insert("/app.js".to_string(), (script.clone(), "text/javascript; charset=utf-8"));
        out.insert(key.to_string(), Package { files, routes: spa.clone(), csp: "default-src 'self'; script-src 'self' 'unsafe-inline'".into() });
    }
    out
}

fn serve(packages: &HashMap<String, Package>, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let uri = req.uri();
    // graft://<key>/<path> on macOS and Linux; http(s)://graft.localhost/<key>/<path> where the webview maps custom
    // schemes onto localhost (Windows, Android), which has no per-app authority: see docs/design/01 §10.2.
    let key = uri.host().unwrap_or_default().to_string();
    let plain = |status: StatusCode, text: &str| {
        Response::builder().status(status).header(header::CONTENT_TYPE, "text/plain; charset=utf-8").body(text.as_bytes().to_vec()).unwrap()
    };
    let Some(pkg) = packages.get(&key) else { return plain(StatusCode::NOT_FOUND, "no such app") };
    let Some(path) = decode_path(uri.path()) else { return plain(StatusCode::BAD_REQUEST, "bad path") };
    // A webview's custom protocol does not say whether a request is a navigation: HTML requests are taken as one.
    let navigate = req.headers().get(header::ACCEPT).and_then(|v| v.to_str().ok()).is_some_and(|a| a.contains("text/html"));
    let has = |p: &str| pkg.files.contains_key(p);
    match resolve_route(&pkg.routes, &has, &path, navigate) {
        RouteResult::File { path, status } => {
            let (body, ty) = &pkg.files[&path];
            let mut b = Response::builder()
                .status(status)
                .header(header::CONTENT_TYPE, *ty)
                .header("x-content-type-options", "nosniff")
                .header(header::CACHE_CONTROL, "no-cache");
            if ty.starts_with("text/html") {
                b = b.header("content-security-policy", pkg.csp.as_str());
            }
            b.body(body.clone()).unwrap()
        }
        RouteResult::Redirect { location, status } => Response::builder()
            .status(status)
            .header(header::LOCATION, location)
            .body(Vec::new())
            .unwrap(),
        RouteResult::NotFound => plain(StatusCode::NOT_FOUND, "not found"),
    }
}

#[tauri::command]
fn report(app: tauri::AppHandle, json: String) {
    println!("GRAFT_TAURI_REPORT {json}");
    app.exit(0);
}

fn main() {
    let packages = Arc::new(demo_packages());
    tauri::Builder::default()
        .register_uri_scheme_protocol("graft", move |_ctx, req| serve(&packages, req))
        .invoke_handler(tauri::generate_handler![report])
        .run(tauri::generate_context!())
        .expect("running the Tauri application");
}
