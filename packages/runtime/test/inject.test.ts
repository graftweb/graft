import { describe, expect, test } from "vitest";
import { injectScripts, makeNonce, scriptsAllowed, withNonce } from "../src/inject.js";

const SELF = "default-src 'self'; script-src 'self'; frame-ancestors https://host.example";
const doc = '<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body><script src="/app.js"></script></body></html>';
const nonce = () => "N0nce";

describe("injectScripts", () => {
  test("history first, then early, right after <head>", () => {
    const r = injectScripts(doc, SELF, { history: "spa", early: true }, nonce)!;
    expect(r.html).toBe(doc.replace("<head>", '<head><script src="/__graft/history.js"></script><script src="/__graft/early.js"></script>'));
    expect([r.csp, r.nonce]).toEqual([SELF, false]);
  });

  test("a multi-page site says so; nothing to insert is null", () => {
    expect(injectScripts(doc, SELF, { history: "mpa" }, nonce)!.html).toContain('<head><script src="/__graft/history.js" data-mode="mpa"></script><meta');
    expect(injectScripts(doc, SELF, {}, nonce)).toBeNull();
    expect(injectScripts(doc, SELF, { history: undefined, early: false }, nonce)).toBeNull();
  });

  test("without a head: after the doctype, else at the start", () => {
    expect(injectScripts("<!DOCTYPE html><p>x", SELF, { early: true }, nonce)!.html).toBe('<!DOCTYPE html><script src="/__graft/early.js"></script><p>x');
    expect(injectScripts("<p>x", SELF, { early: true }, nonce)!.html).toBe('<script src="/__graft/early.js"></script><p>x');
    expect(injectScripts('<HEAD lang="x"><header></header>', SELF, { early: true }, nonce)!.html).toBe('<HEAD lang="x"><script src="/__graft/early.js"></script><header></header>');
  });

  test("not inside a comment, and not after a script that comes before the head", () => {
    const o = { early: true };
    const tag = '<script src="/__graft/early.js"></script>';
    expect(injectScripts("<!doctype html><!-- <head> --><head><title>t</title>", SELF, o, nonce)!.html).toBe("<!doctype html><!-- <head> --><head>" + tag + "<title>t</title>");
    expect(injectScripts("<!doctype html><script>x()</script><head><title>t</title>", SELF, o, nonce)!.html).toBe("<!doctype html>" + tag + "<script>x()</script><head><title>t</title>");
    expect(injectScripts("<!-- a --><!DOCTYPE html><!-- <head> --><p>x", SELF, o, nonce)!.html).toBe("<!-- a --><!DOCTYPE html>" + tag + "<!-- <head> --><p>x");
    expect(injectScripts("<script>x()</script><p>", SELF, o, nonce)!.html).toBe(tag + "<script>x()</script><p>");
  });

  test("long runs of comments, heads or meta tags without an end take linear time", () => {
    const o = { early: true };
    const tag = '<script src="/__graft/early.js"></script>';
    const comments = "<!--" + "--><!--".repeat(50_000);
    expect(injectScripts(comments, SELF, o, nonce)!.html).toBe(tag + comments);
    const empty = "<!---->".repeat(50_000) + "<!doctype html>";
    expect(injectScripts(empty, SELF, o, nonce)!.html).toBe(empty + tag);
    const heads = "<head ".repeat(50_000);
    expect(injectScripts(heads, SELF, o, nonce)!.html).toBe(tag + heads);
    const metas = '<meta http-equiv=content-security-policy"'.repeat(50_000);
    expect(injectScripts(metas, SELF, o, nonce)!.html).toBe(tag + metas);
  }, 2_000);

  test("a policy that refuses same-origin scripts gets a nonce, in the header and on the tags", () => {
    const csp = "default-src 'self'; script-src 'strict-dynamic' 'sha256-abc'; frame-ancestors https://host.example";
    const r = injectScripts(doc, csp, { history: "spa", early: true }, nonce)!;
    expect(r.nonce).toBe(true);
    expect(r.csp).toBe("default-src 'self'; script-src 'strict-dynamic' 'sha256-abc' 'nonce-N0nce'; frame-ancestors https://host.example");
    expect(r.html).toContain('<script src="/__graft/history.js" nonce="N0nce"></script><script src="/__graft/early.js" nonce="N0nce"></script>');
  });

  test("a nonce the policy has is used as it is; a frame that enforces the policy gets no other", () => {
    const keyed = "default-src 'self'; script-src 'self' 'strict-dynamic' 'nonce-app1'";
    const r = injectScripts(doc, keyed, { history: "spa" }, nonce)!;
    expect([r.csp, r.nonce]).toEqual([keyed, false]);
    expect(r.html).toContain('<script src="/__graft/history.js" nonce="app1"></script>');
    expect(injectScripts(doc, keyed, { history: "spa", embedded: true }, nonce)!.html).toContain('nonce="app1"');
    expect(injectScripts(doc, "script-src 'strict-dynamic' 'sha256-abc'", { history: "spa", embedded: true }, nonce)).toBeNull();
    expect(injectScripts(doc, SELF, { history: "spa", embedded: true }, nonce)!.html).toContain('<script src="/__graft/history.js"></script>');
  });

  test("a policy of the document's own that refuses them: nothing inserted", () => {
    const meta = doc.replace("<title>", '<meta http-equiv="Content-Security-Policy" content="script-src ' + "'nonce-x'" + '"><title>');
    expect(injectScripts(meta, SELF, { history: "spa" }, nonce)).toBeNull();
    const allowing = doc.replace("<title>", "<meta http-equiv='content-security-policy' content=\"default-src 'self'\"><title>");
    expect(injectScripts(allowing, SELF, { history: "spa" }, nonce)!.html).toContain("/__graft/history.js");
  });
});

describe("injectScripts: the context script", () => {
  const ctx = '<script src="/__graft/context.js"></script>';
  test("first of all, alone or with the others", () => {
    expect(injectScripts(doc, SELF, { context: true }, nonce)!.html).toBe(doc.replace("<head>", "<head>" + ctx));
    expect(injectScripts(doc, SELF, { context: true, history: "spa", early: true }, nonce)!.html).toBe(
      doc.replace("<head>", "<head>" + ctx + '<script src="/__graft/history.js"></script><script src="/__graft/early.js"></script>'),
    );
  });

  test("alone, it takes no nonce of its own: the document stays cacheable", () => {
    const strict = "default-src 'self'; script-src 'strict-dynamic' 'sha256-abc'";
    expect(injectScripts(doc, strict, { context: true }, nonce)).toBeNull();
    const keyed = "default-src 'self'; script-src 'self' 'strict-dynamic' 'nonce-app1'";
    expect(injectScripts(doc, keyed, { context: true }, nonce)!.html).toContain('<script src="/__graft/context.js" nonce="app1"></script>');
    const r = injectScripts(doc, strict, { context: true, early: true }, nonce)!;
    expect(r.nonce).toBe(true);
    expect(r.html).toContain('<script src="/__graft/context.js" nonce="N0nce"></script><script src="/__graft/early.js" nonce="N0nce"></script>');
  });
});

describe("CSP", () => {
  test("scriptsAllowed: 'self' without 'strict-dynamic', in the directive that decides", () => {
    expect(scriptsAllowed("")).toBe(true);
    expect(scriptsAllowed("img-src 'none'")).toBe(true);
    expect(scriptsAllowed("default-src 'self'")).toBe(true);
    expect(scriptsAllowed("default-src 'none'")).toBe(false);
    expect(scriptsAllowed("default-src 'self'; script-src 'nonce-a'")).toBe(false);
    expect(scriptsAllowed("script-src 'self' 'strict-dynamic'")).toBe(false);
    expect(scriptsAllowed("script-src 'self'; script-src-elem 'none'")).toBe(false);
  });

  test("withNonce: into the deciding directive, script-src from default-src, never turning 'unsafe-inline' off", () => {
    expect(withNonce("script-src 'none'", "n")).toBe("script-src 'nonce-n'");
    expect(withNonce("default-src 'none'; img-src *", "n")).toBe("default-src 'none'; img-src *; script-src 'nonce-n'");
    expect(withNonce("script-src 'self'; script-src-elem https://cdn.example", "n")).toBe("script-src 'self'; script-src-elem https://cdn.example 'nonce-n'");
    expect(withNonce("script-src 'unsafe-inline' https://cdn.example", "n")).toBeNull();
    expect(withNonce("script-src 'unsafe-inline' 'nonce-a'", "n")).toBe("script-src 'unsafe-inline' 'nonce-a' 'nonce-n'");
    expect(withNonce("img-src *", "n")).toBe("img-src *");
  });

  test("nonces differ", () => {
    const a = makeNonce();
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(makeNonce()).not.toBe(a);
  });
});
