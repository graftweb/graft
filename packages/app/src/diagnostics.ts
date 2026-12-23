/** Report uncaught errors (and optionally console errors) to the host (docs/design/04 §SDK.7.5). */

export interface DiagItem {
  kind: "error" | "unhandledrejection" | "console";
  level?: "error" | "warn";
  message: string;
  stack?: string;
  time: number;
}

export interface DiagnosticsOptions {
  errors: boolean;
  console: boolean;
  send(items: DiagItem[]): void;
  target?: Pick<Window, "addEventListener" | "removeEventListener">;
  console_?: Pick<Console, "error" | "warn">;
  now?: () => number;
}

const MAX_PER_SECOND = 20;
const MAX_LENGTH = 4096;

function describe(value: unknown): { message: string; stack?: string } {
  if (value instanceof Error) return value.stack ? { message: value.name + ": " + value.message, stack: value.stack.slice(0, MAX_LENGTH) } : { message: value.name + ": " + value.message };
  if (typeof value === "string") return { message: value };
  try {
    return { message: JSON.stringify(value) ?? String(value) };
  } catch {
    return { message: String(value) };
  }
}

/** Returns a function that removes the hooks. */
export function installDiagnostics(opts: DiagnosticsOptions): () => void {
  const target = opts.target ?? (typeof window === "undefined" ? undefined : window);
  const con = opts.console_ ?? console;
  const now = opts.now ?? (() => Date.now());
  let windowStart = 0;
  let sentInWindow = 0;
  let queue: DiagItem[] = [];
  let scheduled = false;
  let sending = false;

  const push = (item: DiagItem) => {
    if (sending) return; // an error while reporting must not loop
    const t = now();
    if (t - windowStart >= 1000) {
      windowStart = t;
      sentInWindow = 0;
    }
    if (sentInWindow >= MAX_PER_SECOND) return;
    sentInWindow++;
    item.message = item.message.slice(0, MAX_LENGTH);
    queue.push(item);
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        const items = queue;
        queue = [];
        sending = true;
        try {
          opts.send(items);
        } catch {
          // the host is gone; nothing to report to
        } finally {
          sending = false;
        }
      });
    }
  };

  const offs: Array<() => void> = [];
  if (opts.errors && target) {
    const onError = (e: Event) => {
      const ev = e as ErrorEvent;
      push({ kind: "error", time: now(), ...describe(ev.error ?? ev.message) });
    };
    const onRejection = (e: Event) => {
      push({ kind: "unhandledrejection", time: now(), ...describe((e as PromiseRejectionEvent).reason) });
    };
    target.addEventListener("error", onError);
    target.addEventListener("unhandledrejection", onRejection);
    offs.push(() => {
      target.removeEventListener("error", onError);
      target.removeEventListener("unhandledrejection", onRejection);
    });
  }
  if (opts.console) {
    for (const level of ["error", "warn"] as const) {
      const original = con[level];
      con[level] = (...args: unknown[]) => {
        original.apply(con, args);
        push({ kind: "console", level, time: now(), message: args.map((a) => describe(a).message).join(" ") });
      };
      offs.push(() => {
        con[level] = original;
      });
    }
  }
  return () => offs.forEach((off) => off());
}
