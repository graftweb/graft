import type { Dom, FrameLike, FramePlan } from "./deps.js";

const HIDDEN_STYLE = "position:fixed;left:-10000px;top:0;width:1px;height:1px;overflow:hidden;";

/** A frame's title, class and style (MountOptions.frame) over the frame's own style. */
function setAttributes(frame: HTMLIFrameElement, attrs: Parameters<Dom["createFrame"]>[1]): void {
  frame.title = attrs.title ?? "";
  frame.className = attrs.className ?? "";
  frame.style.cssText = "border:0;width:100%;height:100%;display:block;";
  for (const [k, v] of Object.entries(attrs.style ?? {})) frame.style.setProperty(k, v);
}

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
      setAttributes(frame, attrs);
      return frame;
    },
    setAttributes: (frame, attrs) => setAttributes(frame as HTMLIFrameElement, attrs),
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
    setCsp(frame, csp) {
      (frame as HTMLIFrameElement).setAttribute("csp", csp);
    },
    navigateFrame(frame, src) {
      // replace(), as the loader would: no history entry for the loader page.
      (frame as HTMLIFrameElement).contentWindow?.location.replace(src);
    },
    setStyle(frame, property, value) {
      const style = (frame as HTMLIFrameElement).style;
      if (value) style.setProperty(property, value);
      else style.removeProperty(property);
    },
    openTab({ guard }) {
      const view = doc.defaultView!;
      // about:blank first, in the click's task: a popup blocker lets it through. The runtime origin comes later, once
      // the plan is ready; the WindowProxy stays the same across that navigation.
      const w = view.open("about:blank", "_blank");
      if (!w) return null;
      const onLeave = (e: BeforeUnloadEvent) => {
        if (w.closed) return;
        e.preventDefault();
        e.returnValue = "";
      };
      if (guard) view.addEventListener("beforeunload", onLeave);
      return {
        window: w,
        get closed() {
          return w.closed;
        },
        navigate(src) {
          w.location.replace(src);
        },
        focus() {
          w.focus();
        },
        close() {
          view.removeEventListener("beforeunload", onLeave);
          if (!w.closed) w.close();
        },
      };
    },
    async openerBlocked() {
      if ((doc.defaultView as (Window & { crossOriginIsolated?: boolean }) | null)?.crossOriginIsolated) return true;
      try {
        const r = await fetch(doc.location.href, { method: "HEAD", cache: "no-store", credentials: "same-origin" });
        const coop = (r.headers.get("cross-origin-opener-policy") ?? "").split(";")[0]!.trim().toLowerCase();
        return coop === "same-origin";
      } catch {
        return false;
      }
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
