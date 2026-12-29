// /__graft/context.js: a classic script, inserted first in the head of an app's HTML documents and of the loader page
// (docs/design/04 §SDK.4.1). It reads the theme's mode and the locale from the frame name the host gave the iframe and
// puts them on <html> before anything paints: data-graft-theme, data-graft-locale, and the color scheme, as a style
// rule of no specificity, so that the app's own color-scheme still wins. The app SDK calls apply() when the host's
// context changes: a frame keeps the name it was created with for its later documents in Chromium and WebKit.
import { frameContextOf, readFrameContext, type FrameContext } from "@graftweb/protocol";

const root = document.documentElement;
let sheet: CSSStyleSheet | null = null;

function apply(ctx: FrameContext | null): void {
  if (ctx?.theme) root.dataset.graftTheme = ctx.theme;
  else delete root.dataset.graftTheme;
  if (ctx?.locale) root.dataset.graftLocale = ctx.locale;
  else delete root.dataset.graftLocale;
  try {
    if (!sheet) {
      sheet = new CSSStyleSheet();
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    }
    sheet.replaceSync(ctx?.theme ? ":where(:root){color-scheme:" + ctx.theme + "}" : "");
  } catch {
    // No constructable style sheets (Safari before 16.4): the attributes only.
  }
}

if (window.parent !== window) apply(readFrameContext(window.name));
// The SDK hands over app.context as it is: only a valid mode and locale are taken.
(globalThis as unknown as { __graftContext: { apply(ctx: Parameters<typeof frameContextOf>[0]): void } }).__graftContext = { apply: (c) => apply(frameContextOf(c)) };
