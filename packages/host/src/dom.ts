import type { Dom, FrameLike, FramePlan } from "./deps.js";

const HIDDEN_STYLE = "position:fixed;left:-10000px;top:0;width:1px;height:1px;overflow:hidden;";

/** The browser DOM: iframes for instances, a hidden container for background ones (host.launch). */
export function browserDom(doc: Document = document): Dom {
  let hidden: HTMLElement | null = null;
  const hiddenContainer = () => {
    if (!hidden || !hidden.isConnected) {
      hidden = doc.createElement("div");
      hidden.setAttribute("data-graft-hidden", "");
      hidden.setAttribute("aria-hidden", "true");
      hidden.style.cssText = HIDDEN_STYLE;
      doc.body.appendChild(hidden);
    }
    return hidden;
  };
  return {
    createFrame(plan: FramePlan, attrs) {
      const frame = doc.createElement("iframe");
      // Before src: the browser reads the attribute when the frame navigates.
      if (plan.csp) frame.setAttribute("csp", plan.csp);
      frame.src = plan.src;
      frame.setAttribute("sandbox", plan.sandbox);
      if (plan.allow) frame.setAttribute("allow", plan.allow);
      frame.name = plan.name;
      frame.referrerPolicy = "no-referrer";
      if (attrs.title) frame.title = attrs.title;
      if (attrs.className) frame.className = attrs.className;
      frame.style.cssText = "border:0;width:100%;height:100%;display:block;";
      for (const [k, v] of Object.entries(attrs.style ?? {})) frame.style.setProperty(k, v);
      return frame;
    },
    place(frame, container) {
      const parent = (container as HTMLElement | null) ?? hiddenContainer();
      parent.appendChild(frame as HTMLIFrameElement);
    },
    move(frame, container) {
      const el = frame as HTMLIFrameElement;
      const parent = container as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void };
      if (!el.isConnected || typeof parent.moveBefore !== "function" || !parent.isConnected) return false;
      try {
        parent.moveBefore(el, null);
        return true;
      } catch {
        return false;
      }
    },
    remove(frame) {
      (frame as HTMLIFrameElement).remove();
    },
    isVisible(frame: FrameLike) {
      const el = frame as HTMLIFrameElement;
      if (!el.isConnected || doc.visibilityState !== "visible") return false;
      if (hidden && hidden.contains(el)) return false;
      const check = (el as HTMLElement & { checkVisibility?: () => boolean }).checkVisibility;
      return typeof check === "function" ? check.call(el) : el.getClientRects().length > 0;
    },
    now: () => performance.now(),
    deviceMemory: () => (typeof navigator === "undefined" ? undefined : (navigator as Navigator & { deviceMemory?: number }).deviceMemory),
  };
}
