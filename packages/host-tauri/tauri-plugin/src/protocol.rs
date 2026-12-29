//! graft://<key>/<path>: an app's package, served like the service worker serves it (docs/design/01 §5.4, §10.2).

use crate::inject::inject_scripts;
use crate::routes::{decode_path, resolve_route, CompiledRoutes, Mode, RouteResult};
use crate::store::Store;
use regex::Regex;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::RwLock;
use tauri::http::{header, Request, Response, StatusCode};

#[derive(Debug, Clone, Deserialize)]
pub struct FileEntry {
    pub h: String,
    pub s: u64,
    pub t: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HeaderRule {
    pub source: String,
    pub headers: HashMap<String, String>,
}

/// What an origin serves: one package version and the headers the host's policy gives it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    pub app_id: String,
    pub version: String,
    pub content_hash: String,
    pub routes: CompiledRoutes,
    #[serde(default)]
    pub headers: Vec<HeaderRule>,
    pub files: HashMap<String, FileEntry>,
    pub csp: String,
    #[serde(default)]
    pub env: Option<serde_json::Value>,
    /// Insert /__graft/early.js into HTML documents (manifest diagnostics.early).
    #[serde(default)]
    pub early: bool,
    /// Insert /__graft/history.js into HTML documents (manifest routing.bindable).
    #[serde(default)]
    pub history: bool,
}

#[derive(Default)]
pub struct Bindings(RwLock<HashMap<String, Binding>>);

impl Bindings {
    pub fn bind(&self, key: String, b: Binding) {
        self.0.write().unwrap().insert(key, b);
    }
}

fn is_document(t: &str) -> bool {
    let base = t.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    matches!(base.as_str(), "text/html" | "application/xhtml+xml" | "image/svg+xml" | "text/xml" | "application/xml")
        || (base.starts_with("application/") && base.ends_with("+xml"))
}

fn frame_ancestors(b: &Binding) -> String {
    let hosts: Vec<String> = b
        .env
        .as_ref()
        .and_then(|e| e.get("hostOrigins"))
        .and_then(|h| h.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str()).filter(|s| !s.is_empty() && !s.contains([' ', ';', ','])).map(String::from).collect())
        .unwrap_or_default();
    format!("frame-ancestors {}", if hosts.is_empty() { "'none'".to_string() } else { hosts.join(" ") })
}

/// An origin key as the host makes them (originKey: 26 base32 characters), or another DNS label.
pub fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 63 && key.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn plain(status: StatusCode, text: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header("x-content-type-options", "nosniff")
        .body(text.as_bytes().to_vec())
        .unwrap()
}

/// A single "bytes=" range: Some((start, end)) or None to serve the whole file; Err for 416.
fn range(h: Option<&str>, size: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(v) = h.and_then(|v| v.trim().strip_prefix("bytes=")) else { return Ok(None) };
    if v.contains(',') {
        return Ok(None);
    }
    let (a, b) = v.split_once('-').ok_or(())?;
    let (start, end) = match (a.is_empty(), b.is_empty()) {
        (true, true) => return Err(()),
        (true, false) => {
            let n: u64 = b.parse().map_err(|_| ())?;
            if n == 0 {
                return Err(());
            }
            (size.saturating_sub(n), size.saturating_sub(1))
        }
        (false, _) => {
            let s: u64 = a.parse().map_err(|_| ())?;
            let e: u64 = if b.is_empty() { size.saturating_sub(1) } else { b.parse::<u64>().map_err(|_| ())?.min(size.saturating_sub(1)) };
            (s, e)
        }
    };
    if start >= size || start > end {
        return Err(());
    }
    Ok(Some((start, end)))
}

/// The runtime's scripts (/__graft/context.js, /__graft/history.js, /__graft/early.js) and the app SDK for apps without a build step
/// (/__graft/sdk/app.js and its chunks): the host application ships these files of @graftweb/runtime's dist/site/__graft/
/// among its frontend assets, at the same paths.
pub type SdkAsset<'a> = &'a dyn Fn(&str) -> Option<(Vec<u8>, String)>;

const RUNTIME_SCRIPTS: [&str; 3] = ["/__graft/context.js", "/__graft/history.js", "/__graft/early.js"];

fn is_html(t: &str) -> bool {
    t.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("text/html")
}

/// A nonce for a document's inserted scripts: 128 bits from the standard library's randomly keyed hashers.
fn nonce() -> String {
    use std::hash::{BuildHasher, Hasher};
    let part = || {
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u64(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos() as u64));
        format!("{:016x}", h.finish())
    };
    part() + &part()
}

/// The origin key of a request. On macOS, iOS and Linux apps are on graft://<key>/. On Windows and Android Tauri serves
/// a custom scheme as http(s)://<scheme>.localhost/ and hands the protocol every request whose URL starts with
/// http(s)://graft., rewritten to graft://<rest>: apps there are on http(s)://graft.<key>.localhost/, which arrives as
/// graft://<key>.localhost/ (docs/design/01 §10.2.1).
fn key_of(host: &str) -> &str {
    host.strip_suffix(".localhost").unwrap_or(host)
}

pub fn serve(store: &Store, bindings: &Bindings, sdk: SdkAsset<'_>, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let uri = req.uri();
    let key = key_of(uri.host().unwrap_or_default());
    let map = bindings.0.read().unwrap();
    let Some(b) = map.get(key) else { return plain(StatusCode::NOT_FOUND, "no app is bound to this origin") };
    let Some(path) = decode_path(uri.path()) else { return plain(StatusCode::BAD_REQUEST, "bad path") };
    let sdk_path = path.strip_prefix("/__graft/sdk/");
    if sdk_path.is_some() || RUNTIME_SCRIPTS.contains(&path.as_str()) {
        if sdk_path.is_some_and(|rest| rest.split('/').any(|s| s.is_empty() || s == "..")) {
            return plain(StatusCode::BAD_REQUEST, "bad path");
        }
        return match sdk(&path[1..]) {
            Some((bytes, ty)) => Response::builder()
                .header(header::CONTENT_TYPE, ty)
                .header(header::CACHE_CONTROL, "no-cache")
                .header("x-content-type-options", "nosniff")
                .body(bytes)
                .unwrap(),
            None => plain(StatusCode::NOT_FOUND, "the host application does not ship this file of the runtime under /__graft/"),
        };
    }
    if path == "/__graft/env.json" {
        return Response::builder()
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CACHE_CONTROL, "no-store")
            .body(serde_json::to_vec(&b.env).unwrap_or_default())
            .unwrap();
    }
    if req.method() != "GET" && req.method() != "HEAD" {
        return plain(StatusCode::METHOD_NOT_ALLOWED, "apps have no server");
    }
    // A custom protocol does not tell navigations apart: a request that accepts HTML is taken as one.
    let navigate = req.headers().get(header::ACCEPT).and_then(|v| v.to_str().ok()).is_some_and(|a| a.contains("text/html"));
    let has = |p: &str| b.files.contains_key(p);
    match resolve_route(&b.routes, &has, &path, navigate) {
        RouteResult::Redirect { location, status } => {
            let q = uri.query().map(|q| format!("?{q}")).unwrap_or_default();
            Response::builder().status(status).header(header::LOCATION, format!("{location}{q}")).body(Vec::new()).unwrap()
        }
        RouteResult::NotFound => plain(StatusCode::NOT_FOUND, "not found"),
        RouteResult::File { path, status } => {
            let f = &b.files[&path];
            let Ok(mut bytes) = std::fs::read(store.package_path(&f.h)) else {
                return plain(StatusCode::SERVICE_UNAVAILABLE, "file missing from the package store");
            };
            // As the service worker does (packages/runtime/src/serve.ts): the app's CSP on every type that renders as a
            // document able to run script, frame-ancestors alone on everything else.
            let mut csp = if is_document(&f.t) { b.csp.clone() } else { frame_ancestors(b) };
            let mut etag = Some(format!("\"{}\"", f.h));
            let mut cache = "no-cache";
            let history = b.history.then_some(if b.routes.mode == Mode::Static { "mpa" } else { "spa" });
            if is_html(&f.t) {
                if let Some(r) = std::str::from_utf8(&bytes).ok().and_then(|html| inject_scripts(html, &csp, true, history, b.early, nonce)) {
                    bytes = r.html.into_bytes();
                    csp = r.csp;
                    if r.nonce {
                        // Every response differs: nothing to revalidate, nothing to keep.
                        etag = None;
                        cache = "no-store";
                    } else {
                        let kind = match history { Some("mpa") => "m", Some(_) => "h", None => "" };
                        etag = Some(format!("\"{}-c{}{}\"", f.h, kind, if b.early { "e" } else { "" }));
                    }
                }
            }
            let mut res = Response::builder()
                .header(header::CONTENT_TYPE, f.t.as_str())
                .header(header::CACHE_CONTROL, cache)
                .header("x-content-type-options", "nosniff")
                .header("referrer-policy", "no-referrer")
                .header(header::ACCEPT_RANGES, "bytes")
                .header("content-security-policy", csp);
            if let Some(e) = etag {
                res = res.header(header::ETAG, e);
            }
            for rule in &b.headers {
                if Regex::new(&rule.source).is_ok_and(|r| r.is_match(&path)) {
                    for (k, v) in &rule.headers {
                        res = res.header(k.as_str(), v.as_str());
                    }
                }
            }
            let size = bytes.len() as u64;
            let rng = if status == 200 { range(req.headers().get(header::RANGE).and_then(|v| v.to_str().ok()), size) } else { Ok(None) };
            match rng {
                Err(()) => Response::builder().status(416).header(header::CONTENT_RANGE, format!("bytes */{size}")).body(Vec::new()).unwrap(),
                Ok(Some((s, e))) => res
                    .status(206)
                    .header(header::CONTENT_RANGE, format!("bytes {s}-{e}/{size}"))
                    .body(if req.method() == "HEAD" { Vec::new() } else { bytes[s as usize..=e as usize].to_vec() })
                    .unwrap(),
                Ok(None) => res.status(status).body(if req.method() == "HEAD" { Vec::new() } else { bytes }).unwrap(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{is_document, key_of, range, serve, Binding, Bindings};
    use crate::store::Store;
    use sha2::{Digest, Sha256};
    use tauri::http::{header, Request};

    /// An origin serving one index.html; what it answers for a navigation to /.
    fn page(html: &str, binding: serde_json::Value) -> (String, Option<String>, Option<String>, Option<String>) {
        let dir = std::env::temp_dir().join(format!("graft-protocol-test-{}-{:?}", std::process::id(), std::thread::current().id()));
        let store = Store::new(dir).unwrap();
        let h = format!("{:x}", Sha256::digest(html.as_bytes()));
        store.pkg_put(&h, html.as_bytes()).unwrap();
        let mut b = serde_json::json!({
            "appId": "com.acme.app", "version": "1.0.0", "contentHash": "c",
            "routes": { "mode": "spa", "fallback": "/index.html", "exclude": [], "cleanUrls": true, "trailingSlash": "auto", "rewrites": [] },
            "files": { "/index.html": { "h": h, "s": html.len(), "t": "text/html; charset=utf-8" } },
            "csp": "default-src 'self'; script-src 'self'",
        });
        b.as_object_mut().unwrap().extend(binding.as_object().unwrap().clone());
        let bindings = Bindings::default();
        bindings.bind("k".into(), serde_json::from_value::<Binding>(b).unwrap());
        let req = Request::builder().uri("graft://k/").header(header::ACCEPT, "text/html").body(Vec::new()).unwrap();
        let res = serve(&store, &bindings, &|_| None, req);
        let get = |k: &str| res.headers().get(k).map(|v| v.to_str().unwrap().to_string());
        (String::from_utf8(res.body().clone()).unwrap(), get("content-security-policy"), get("etag"), get("cache-control"))
    }

    #[test]
    fn documents_get_the_runtime_scripts() {
        let html = "<!doctype html><html><head><title>t</title></head></html>";
        let (body, csp, etag, _) = page(html, serde_json::json!({}));
        assert_eq!(body, html.replace("<head>", "<head><script src=\"/__graft/context.js\"></script>"));
        assert!(etag.unwrap().ends_with("-c\""));
        let (body, _, etag, _) = page(html, serde_json::json!({ "history": true, "early": true }));
        assert!(body.starts_with("<!doctype html><html><head><script src=\"/__graft/context.js\"></script><script src=\"/__graft/history.js\"></script><script src=\"/__graft/early.js\"></script><title>"), "{body}");
        assert!(etag.unwrap().ends_with("-che\""));
        assert_eq!(csp.unwrap(), "default-src 'self'; script-src 'self'");
        let mut mpa = serde_json::json!({ "history": true });
        mpa["routes"] = serde_json::json!({ "mode": "static", "fallback": "/index.html", "exclude": [], "cleanUrls": true, "trailingSlash": "auto", "rewrites": [] });
        assert!(page(html, mpa).0.contains("<script src=\"/__graft/history.js\" data-mode=\"mpa\"></script>"));
        let (body, csp, etag, cache) = page(html, serde_json::json!({ "history": true, "csp": "script-src 'strict-dynamic' 'sha256-x'" }));
        let nonce = csp.as_deref().and_then(|c| c.split("'nonce-").nth(1)).and_then(|n| n.split('\'').next()).unwrap().to_string();
        assert_eq!(nonce.len(), 32);
        assert!(body.contains(&format!("<script src=\"/__graft/history.js\" nonce=\"{nonce}\"></script>")));
        assert_eq!((etag, cache.as_deref()), (None, Some("no-store")));
    }

    #[test]
    fn keys() {
        assert_eq!(key_of("abcdefghijklmnopqrstuvwxyz"), "abcdefghijklmnopqrstuvwxyz");
        assert_eq!(key_of("abcdefghijklmnopqrstuvwxyz.localhost"), "abcdefghijklmnopqrstuvwxyz");
        assert_eq!(key_of("localhost"), "localhost");
    }

    #[test]
    fn document_types() {
        for t in ["text/html; charset=utf-8", "image/svg+xml; charset=utf-8", "application/xhtml+xml", "text/xml", "application/atom+xml"] {
            assert!(is_document(t), "{t}");
        }
        for t in ["text/javascript; charset=utf-8", "image/png", "application/json", "text/plain"] {
            assert!(!is_document(t), "{t}");
        }
    }

    #[test]
    fn ranges() {
        assert_eq!(range(None, 100), Ok(None));
        assert_eq!(range(Some("bytes=0-9"), 100), Ok(Some((0, 9))));
        assert_eq!(range(Some("bytes=90-"), 100), Ok(Some((90, 99))));
        assert_eq!(range(Some("bytes=-10"), 100), Ok(Some((90, 99))));
        assert_eq!(range(Some("bytes=100-"), 100), Err(()));
        assert_eq!(range(Some("bytes=0-1,5-6"), 100), Ok(None));
    }
}
