//! The runtime's scripts in an app's HTML documents (docs/design/01 §5.4, 07 §5.1–5.2), inserted as the service worker
//! inserts them (packages/runtime/src/inject.ts): the host's context (theme, locale), the history shim of a bindable app,
//! then the early script, first in the head; a nonce where the app's CSP refuses same-origin scripts.

use regex::Regex;
use std::sync::OnceLock;

pub struct Injected {
    pub html: String,
    /// The response's CSP: the given one, or with the nonce of the inserted scripts.
    pub csp: String,
    /// A fresh nonce was added: the document differs on every response.
    pub nonce: bool,
}

fn parse(csp: &str) -> Vec<Vec<String>> {
    csp.split(';').map(|d| d.split_ascii_whitespace().map(String::from).collect::<Vec<_>>()).filter(|d| !d.is_empty()).collect()
}

/// The directive that decides about <script src> elements.
fn script_list(d: &[Vec<String>]) -> Option<usize> {
    ["script-src-elem", "script-src", "default-src"].iter().find_map(|n| d.iter().position(|x| x[0] == *n))
}

/// Whether a policy admits a same-origin <script src> without a nonce: 'self' and no 'strict-dynamic'.
pub fn scripts_allowed(csp: &str) -> bool {
    let d = parse(csp);
    match script_list(&d) {
        None => true,
        Some(i) => d[i].iter().any(|x| x == "'self'") && !d[i].iter().any(|x| x == "'strict-dynamic'"),
    }
}

/// The policy with a nonce for the inserted scripts, or None where a nonce would turn the app's 'unsafe-inline' off.
pub fn with_nonce(csp: &str, nonce: &str) -> Option<String> {
    let mut d = parse(csp);
    let Some(i) = script_list(&d) else { return Some(csp.to_string()) };
    let src = &d[i];
    let keyed = src.iter().any(|x| ["'nonce-", "'sha256-", "'sha384-", "'sha512-"].iter().any(|p| x.starts_with(p)) || x == "'strict-dynamic'");
    if src.iter().any(|x| x == "'unsafe-inline'") && !keyed {
        return None;
    }
    let mut list: Vec<String> = src[1..].iter().filter(|x| *x != "'none'").cloned().collect();
    list.push(format!("'nonce-{nonce}'"));
    if src[0] == "default-src" {
        d.push(std::iter::once("script-src".to_string()).chain(list).collect());
    } else {
        let name = src[0].clone();
        d[i] = std::iter::once(name).chain(list).collect();
    }
    Some(d.iter().map(|x| x.join(" ")).collect::<Vec<_>>().join("; "))
}

fn re(cell: &'static OnceLock<Regex>, src: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(src).unwrap())
}

fn unescape(s: &str) -> String {
    s.replace("&quot;", "\"").replace("&#39;", "'").replace("&apos;", "'").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")
}

/// The document with the scripts first in its head, or None when none applies or the document's policy refuses them.
/// context: /__graft/context.js, only where it alone needs no nonce of its own. history: Some("spa") or Some("mpa") for
/// a bindable app.
pub fn inject_scripts(html: &str, csp: &str, context: bool, history: Option<&str>, early: bool, nonce: impl FnOnce() -> String) -> Option<Injected> {
    if !context && history.is_none() && !early {
        return None;
    }
    static META: OnceLock<Regex> = OnceLock::new();
    static CONTENT: OnceLock<Regex> = OnceLock::new();
    // A policy of the document's own (<meta http-equiv>) also applies, and no nonce of ours is in it.
    for m in re(&META, r#"(?i)<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>"#).find_iter(html) {
        if let Some(c) = re(&CONTENT, r#"(?i)\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')"#).captures(m.as_str()) {
            let v = c.get(1).or_else(|| c.get(2)).map(|x| x.as_str()).unwrap_or("");
            if !scripts_allowed(&unescape(v)) {
                return None;
            }
        }
    }
    let mut n = String::new();
    let mut out = csp.to_string();
    let mut fresh = false;
    if !scripts_allowed(csp) {
        // A nonce of the policy's own serves as it is: the CSP stays, and so does the document.
        let d = parse(csp);
        n = script_list(&d).and_then(|i| d[i].iter().find_map(|x| x.strip_prefix("'nonce-").and_then(|v| v.strip_suffix('\'')).map(String::from))).unwrap_or_default();
        if n.is_empty() {
            if history.is_none() && !early {
                return None;
            }
            n = nonce();
            fresh = true;
            out = with_nonce(csp, &n)?;
        }
    }
    let attr = if n.is_empty() { String::new() } else { format!(" nonce=\"{n}\"") };
    let mut tags = String::new();
    if context {
        tags += &format!("<script src=\"/__graft/context.js\"{attr}></script>");
    }
    if let Some(mode) = history {
        let m = if mode == "mpa" { " data-mode=\"mpa\"" } else { "" };
        tags += &format!("<script src=\"/__graft/history.js\"{m}{attr}></script>");
    }
    if early {
        tags += &format!("<script src=\"/__graft/early.js\"{attr}></script>");
    }
    Some(Injected { html: insert_first(html, &tags), csp: out, nonce: fresh })
}

/// Before any of the app's scripts: right after the first <head> tag outside a comment, unless a script comes before
/// it (the head starts on its own then); otherwise after the doctype, or at the start.
fn insert_first(html: &str, tags: &str) -> String {
    static HEAD: OnceLock<Regex> = OnceLock::new();
    static DOCTYPE: OnceLock<Regex> = OnceLock::new();
    static SCRIPT: OnceLock<Regex> = OnceLock::new();
    let in_comment = |i: usize| match (html[..i].rfind("<!--"), html[..i].rfind("-->")) {
        (Some(open), Some(close)) => close < open,
        (Some(_), None) => true,
        _ => false,
    };
    let mut at = None;
    for m in re(&HEAD, r"(?i)<head(\s[^>]*)?>").find_iter(html) {
        if in_comment(m.start()) {
            continue;
        }
        if !re(&SCRIPT, r"(?i)<script").is_match(&html[..m.start()]) {
            at = Some(m.end());
        }
        break;
    }
    let at = at.unwrap_or_else(|| re(&DOCTYPE, r"(?i)^\s*(<!--[\s\S]*?-->\s*)*<!doctype[^>]*>").find(html).map_or(0, |m| m.end()));
    format!("{}{}{}", &html[..at], tags, &html[at..])
}

#[cfg(test)]
mod tests {
    use super::{inject_scripts, scripts_allowed, with_nonce};

    const SELF: &str = "default-src 'self'; script-src 'self'; frame-ancestors https://host.example";
    const DOC: &str = "<!doctype html><html><head><meta charset=\"utf-8\"><title>t</title></head><body></body></html>";
    fn nonce() -> String {
        "N0nce".into()
    }

    #[test]
    fn inserts_history_then_early() {
        let r = inject_scripts(DOC, SELF, false, Some("spa"), true, nonce).unwrap();
        assert_eq!(r.html, DOC.replace("<head>", "<head><script src=\"/__graft/history.js\"></script><script src=\"/__graft/early.js\"></script>"));
        assert_eq!((r.csp.as_str(), r.nonce), (SELF, false));
        assert!(inject_scripts(DOC, SELF, false, Some("mpa"), false, nonce).unwrap().html.contains("<head><script src=\"/__graft/history.js\" data-mode=\"mpa\"></script><meta"));
        assert!(inject_scripts(DOC, SELF, false, None, false, nonce).is_none());
        assert_eq!(inject_scripts("<!DOCTYPE html><p>x", SELF, false, None, true, nonce).unwrap().html, "<!DOCTYPE html><script src=\"/__graft/early.js\"></script><p>x");
        assert_eq!(inject_scripts("<p>x", SELF, false, None, true, nonce).unwrap().html, "<script src=\"/__graft/early.js\"></script><p>x");
        assert_eq!(inject_scripts("<HEAD lang=\"x\"><header>", SELF, false, None, true, nonce).unwrap().html, "<HEAD lang=\"x\"><script src=\"/__graft/early.js\"></script><header>");
        let tag = "<script src=\"/__graft/early.js\"></script>";
        let at = |h: &str| inject_scripts(h, SELF, false, None, true, nonce).unwrap().html;
        assert_eq!(at("<!doctype html><!-- <head> --><head><title>t</title>"), format!("<!doctype html><!-- <head> --><head>{tag}<title>t</title>"));
        assert_eq!(at("<!doctype html><script>x()</script><head><title>t</title>"), format!("<!doctype html>{tag}<script>x()</script><head><title>t</title>"));
        assert_eq!(at("<!-- a --><!DOCTYPE html><!-- <head> --><p>x"), format!("<!-- a --><!DOCTYPE html>{tag}<!-- <head> --><p>x"));
        assert_eq!(at("<script>x()</script><p>"), format!("{tag}<script>x()</script><p>"));
    }

    #[test]
    fn nonce_where_needed() {
        let csp = "default-src 'self'; script-src 'strict-dynamic' 'sha256-abc'; frame-ancestors https://host.example";
        let r = inject_scripts(DOC, csp, false, Some("spa"), true, nonce).unwrap();
        assert!(r.nonce);
        assert_eq!(r.csp, "default-src 'self'; script-src 'strict-dynamic' 'sha256-abc' 'nonce-N0nce'; frame-ancestors https://host.example");
        assert!(r.html.contains("<script src=\"/__graft/history.js\" nonce=\"N0nce\"></script><script src=\"/__graft/early.js\" nonce=\"N0nce\"></script>"));
        let meta = DOC.replace("<title>", "<meta http-equiv=\"Content-Security-Policy\" content=\"script-src 'nonce-x'\"><title>");
        assert!(inject_scripts(&meta, SELF, false, Some("spa"), false, nonce).is_none());
        let own = inject_scripts(DOC, "script-src 'strict-dynamic' 'nonce-app1'", false, Some("spa"), false, nonce).unwrap();
        assert_eq!((own.csp.as_str(), own.nonce), ("script-src 'strict-dynamic' 'nonce-app1'", false));
        assert!(own.html.contains("<script src=\"/__graft/history.js\" nonce=\"app1\"></script>"));
        let allowing = DOC.replace("<title>", "<meta http-equiv='content-security-policy' content=\"default-src 'self'\"><title>");
        assert!(inject_scripts(&allowing, SELF, false, Some("spa"), false, nonce).is_some());
    }

    #[test]
    fn context_first_and_without_a_nonce_of_its_own() {
        let ctx = "<script src=\"/__graft/context.js\"></script>";
        assert_eq!(inject_scripts(DOC, SELF, true, None, false, nonce).unwrap().html, DOC.replace("<head>", &format!("<head>{ctx}")));
        let all = inject_scripts(DOC, SELF, true, Some("spa"), true, nonce).unwrap().html;
        assert!(all.contains(&format!("<head>{ctx}<script src=\"/__graft/history.js\"></script><script src=\"/__graft/early.js\"></script>")));
        let strict = "default-src 'self'; script-src 'strict-dynamic' 'sha256-abc'";
        assert!(inject_scripts(DOC, strict, true, None, false, nonce).is_none());
        let keyed = inject_scripts(DOC, "script-src 'strict-dynamic' 'nonce-app1'", true, None, false, nonce).unwrap();
        assert!(keyed.html.contains("<script src=\"/__graft/context.js\" nonce=\"app1\"></script>"));
        let r = inject_scripts(DOC, strict, true, None, true, nonce).unwrap();
        assert!(r.nonce && r.html.contains("<script src=\"/__graft/context.js\" nonce=\"N0nce\"></script><script src=\"/__graft/early.js\" nonce=\"N0nce\"></script>"));
    }

    #[test]
    fn csp() {
        assert!(scripts_allowed(""));
        assert!(scripts_allowed("img-src 'none'"));
        assert!(scripts_allowed("default-src 'self'"));
        assert!(!scripts_allowed("default-src 'none'"));
        assert!(!scripts_allowed("default-src 'self'; script-src 'nonce-a'"));
        assert!(!scripts_allowed("script-src 'self' 'strict-dynamic'"));
        assert!(!scripts_allowed("script-src 'self'; script-src-elem 'none'"));
        assert_eq!(with_nonce("script-src 'none'", "n").unwrap(), "script-src 'nonce-n'");
        assert_eq!(with_nonce("default-src 'none'; img-src *", "n").unwrap(), "default-src 'none'; img-src *; script-src 'nonce-n'");
        assert_eq!(with_nonce("script-src 'self'; script-src-elem https://cdn.example", "n").unwrap(), "script-src 'self'; script-src-elem https://cdn.example 'nonce-n'");
        assert!(with_nonce("script-src 'unsafe-inline' https://cdn.example", "n").is_none());
        assert_eq!(with_nonce("script-src 'unsafe-inline' 'nonce-a'", "n").unwrap(), "script-src 'unsafe-inline' 'nonce-a' 'nonce-n'");
        assert_eq!(with_nonce("img-src *", "n").unwrap(), "img-src *");
    }
}
