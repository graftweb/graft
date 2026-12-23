//! The routing rules of docs/design/01 §5.4, as the service worker runs them (packages/protocol/src/manifest/routes.ts),
//! for runtimes that serve packages natively. Both run the vectors of packages/protocol/test/route-vectors.json.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

/// A manifest's compiled routes (ResolvedManifest.routes): regular expressions are sources, JSON-serializable.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledRoutes {
    pub mode: Mode,
    pub fallback: String,
    pub exclude: Vec<String>,
    pub clean_urls: bool,
    pub trailing_slash: TrailingSlash,
    #[serde(default)]
    pub not_found: Option<String>,
    pub rewrites: Vec<Rewrite>,
    #[serde(skip)]
    compiled: OnceLock<(Vec<Regex>, Vec<Regex>)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Spa,
    Static,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrailingSlash {
    Auto,
    Always,
    Never,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Rewrite {
    pub source: String,
    pub destination: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum RouteResult {
    File { path: String, status: u16 },
    Redirect { location: String, status: u16 },
    NotFound,
}

impl CompiledRoutes {
    fn regexes(&self) -> &(Vec<Regex>, Vec<Regex>) {
        self.compiled.get_or_init(|| {
            let ex = self.exclude.iter().filter_map(|s| Regex::new(s).ok()).collect();
            let rw = self.rewrites.iter().map(|r| Regex::new(&r.source).unwrap_or_else(|_| Regex::new("$^").unwrap())).collect();
            (ex, rw)
        })
    }
}

fn file(path: impl Into<String>, status: u16) -> RouteResult {
    RouteResult::File { path: path.into(), status }
}
fn redirect(location: impl Into<String>) -> RouteResult {
    RouteResult::Redirect { location: location.into(), status: 301 }
}

fn as_file(routes: &CompiledRoutes, has: &dyn Fn(&str) -> bool, path: &str) -> Option<String> {
    if path.ends_with('/') {
        let p = format!("{path}index.html");
        return has(&p).then_some(p);
    }
    if has(path) {
        return Some(path.to_string());
    }
    let html = format!("{path}.html");
    if routes.clean_urls && has(&html) {
        return Some(html);
    }
    let index = format!("{path}/index.html");
    has(&index).then_some(index)
}

/// Which file answers a request for a decoded path.
pub fn resolve_route(routes: &CompiledRoutes, has: &dyn Fn(&str) -> bool, path: &str, navigate: bool) -> RouteResult {
    if !path.ends_with('/') && has(path) {
        return file(path, 200);
    }
    if let Some(dir) = path.strip_suffix('/') {
        let index = format!("{path}index.html");
        if has(&index) {
            if routes.trailing_slash == TrailingSlash::Never && path != "/" {
                return redirect(dir);
            }
            return file(index, 200);
        }
        if routes.trailing_slash != TrailingSlash::Always && path != "/" && routes.clean_urls && has(&format!("{dir}.html")) {
            return redirect(dir);
        }
    } else {
        let html = format!("{path}.html");
        if routes.clean_urls && has(&html) {
            return file(html, 200);
        }
        let index = format!("{path}/index.html");
        if has(&index) {
            if routes.trailing_slash == TrailingSlash::Never {
                return file(index, 200);
            }
            return redirect(format!("{path}/"));
        }
    }

    let (exclude, rewrites) = routes.regexes();
    let param = Regex::new(r":([A-Za-z_][A-Za-z0-9_]*)[*+]?").unwrap();
    for (i, re) in rewrites.iter().enumerate() {
        let Some(caps) = re.captures(path) else { continue };
        let dest = param.replace_all(&routes.rewrites[i].destination, |c: &regex::Captures| {
            caps.name(&c[1]).map(|m| m.as_str().to_string()).unwrap_or_default()
        });
        let dest = Regex::new(r"/{2,}").unwrap().replace_all(&dest, "/").into_owned();
        if let Some(target) = as_file(routes, has, &dest) {
            return file(target, 200);
        }
    }

    if navigate && routes.mode == Mode::Spa && !exclude.iter().any(|r| r.is_match(path)) && has(&routes.fallback) {
        return file(routes.fallback.clone(), 200);
    }
    if let Some(nf) = &routes.not_found {
        if has(nf) {
            return file(nf.clone(), 404);
        }
    }
    RouteResult::NotFound
}

/// The path a URL path names: percent-decoded per segment and NFC-normalized by the caller's input (package paths are NFC).
pub fn decode_path(raw: &str) -> Option<String> {
    let mut out = String::new();
    for (i, seg) in raw.split('/').enumerate() {
        if i > 0 {
            out.push('/');
        }
        out.push_str(&percent_encoding::percent_decode_str(seg).decode_utf8().ok()?);
    }
    Some(if out.starts_with('/') { out } else { format!("/{out}") })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Vector {
        name: String,
        files: Vec<String>,
        cases: Vec<Case>,
    }
    #[derive(Deserialize)]
    struct Case {
        path: String,
        navigate: bool,
        expect: RouteResult,
    }

    /// The vectors with their routes as the TypeScript validator compiles them (route-vectors.compiled.json, which the
    /// protocol tests keep current).
    #[test]
    fn vectors() {
        let raw = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../packages/protocol/test/route-vectors.compiled.json"))
            .expect("packages/protocol/test/route-vectors.compiled.json");
        let vectors: Vec<(Vector, CompiledRoutes)> = serde_json::from_str::<Vec<serde_json::Value>>(&raw)
            .unwrap()
            .into_iter()
            .map(|v| (serde_json::from_value(v.clone()).unwrap(), serde_json::from_value(v["compiled"].clone()).unwrap()))
            .collect();
        assert!(!vectors.is_empty());
        for (v, routes) in vectors {
            let has = |p: &str| v.files.iter().any(|f| f == p);
            for c in &v.cases {
                assert_eq!(resolve_route(&routes, &has, &c.path, c.navigate), c.expect, "{}: {}", v.name, c.path);
            }
        }
    }

    #[test]
    fn decodes_paths() {
        assert_eq!(decode_path("/a%20b/%E4%BD%A0").as_deref(), Some("/a b/你"));
        assert_eq!(decode_path("/%FF"), None);
    }
}
