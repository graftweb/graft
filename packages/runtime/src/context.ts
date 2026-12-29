// /__graft/context.js: a classic script, inserted first in the head of an app's HTML documents and of the loader page
// (docs/design/04 §SDK.4.1). It reads the theme's mode and the locale from the frame name the host gave the iframe and
// puts them on <html> before anything paints: data-graft-theme, data-graft-locale, and the color scheme, as a style
// rule of no specificity, so that the app's own color-scheme still wins. The app SDK calls apply() when the host's
// context changes: a frame keeps the name it was created with for its later documents in Chromium and WebKit.
// When the host sizes the frame to its content (MountOptions.autoHeight), the script reports the height of <html>
// with a ResizeObserver: at most once a frame, and only when it changed. app.reportSize() takes over.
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

let sizing = false;

function reportSize(): void {
  // Only to the frame's parent: its origin where the browser tells it, else the runtime's host origins (Firefox masks
  // ancestor origins of a no-referrer frame), which the frame-ancestors policy already holds the parent to.
  let targets: string[] = [];
  let last = -1;
  const send = () => {
    const h = Math.ceil(root.getBoundingClientRect().height);
    if (!sizing || h === last || !targets.length) return;
    last = h;
    for (const t of targets) window.parent.postMessage({ graft: "size", height: h }, t);
  };
  // ResizeObserver callbacks come with the rendering of a frame: no more than one report a frame.
  new ResizeObserver(send).observe(root);
  const anc = (location as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins?.[0];
  if (anc && anc !== "null") targets = [anc];
  else fetch("/__graft/env.json").then((r) => r.json()).then((env: { hostOrigins?: string[] }) => { targets = env.hostOrigins ?? []; send(); }, () => undefined);
}

if (window.parent !== window) {
  const ctx = readFrameContext(window.name);
  apply(ctx);
  if (ctx?.size && typeof ResizeObserver === "function") {
    sizing = true;
    reportSize();
  }
}
// The SDK hands over app.context as it is: only a valid mode and locale are taken. app.reportSize() stops the reports.
(globalThis as unknown as { __graftContext: { apply(ctx: Parameters<typeof frameContextOf>[0]): void; stopSize(): void } }).__graftContext = {
  apply: (c) => apply(frameContextOf(c)),
  stopSize: () => void (sizing = false),
};
