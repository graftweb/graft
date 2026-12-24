//! graft://<key>/<path>: an app's package, served like the service worker serves it (docs/design/01 §5.4, §10.2).

use crate::routes::{decode_path, resolve_route, CompiledRoutes, RouteResult};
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

/// The app SDK for apps without a build step (/__graft/sdk/app.js and its chunks): the host application ships the
/// files of @graftweb/runtime's dist/site/__graft/sdk/ among its frontend assets, at the same path.
pub type SdkAsset<'a> = &'a dyn Fn(&str) -> Option<(Vec<u8>, String)>;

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
    if let Some(rest) = path.strip_prefix("/__graft/sdk/") {
        if rest.split('/').any(|s| s.is_empty() || s == "..") {
            return plain(StatusCode::BAD_REQUEST, "bad path");
        }
        return match sdk(&path[1..]) {
            Some((bytes, ty)) => Response::builder()
                .header(header::CONTENT_TYPE, ty)
                .header(header::CACHE_CONTROL, "no-cache")
                .header("x-content-type-options", "nosniff")
                .body(bytes)
                .unwrap(),
            None => plain(StatusCode::NOT_FOUND, "the host application does not ship the app SDK at /__graft/sdk/"),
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
            let Ok(bytes) = std::fs::read(store.package_path(&f.h)) else {
                return plain(StatusCode::SERVICE_UNAVAILABLE, "file missing from the package store");
            };
            let mut res = Response::builder()
                .header(header::CONTENT_TYPE, f.t.as_str())
                .header(header::ETAG, format!("\"{}\"", f.h))
                .header(header::CACHE_CONTROL, "no-cache")
                .header("x-content-type-options", "nosniff")
                .header("referrer-policy", "no-referrer")
                .header(header::ACCEPT_RANGES, "bytes");
            // As the service worker does (packages/runtime/src/serve.ts): the app's CSP on every type that renders as a
            // document able to run script, frame-ancestors alone on everything else.
            res = res.header("content-security-policy", if is_document(&f.t) { b.csp.clone() } else { frame_ancestors(b) });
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
    use super::{is_document, key_of, range};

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
