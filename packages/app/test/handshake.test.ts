import { afterEach, describe, expect, test, vi } from "vitest";
import { connectEndpoint, type TargetWindow, type WindowLike } from "../src/rpc/connect.js";

const HOST = "https://erp.test";

/** An embedding window that answers hello with a welcome from the given origin. */
function embedded(origin: string) {
  const listeners = new Set<(e: MessageEvent) => void>();
  const self: WindowLike = {
    addEventListener: (_t, fn) => void listeners.add(fn),
    removeEventListener: (_t, fn) => void listeners.delete(fn),
  };
  const parent: TargetWindow = {
    postMessage() {
      const ch = new MessageChannel();
      const data = { graft: "welcome", v: 1, appId: "com.acme.report", instanceId: "i1", docSeq: 1, host: { origin, caps: [] } };
      queueMicrotask(() => {
        for (const fn of [...listeners]) fn({ source: parent, origin, data, ports: [ch.port1] } as unknown as MessageEvent);
      });
    },
  };
  return { self, parent };
}

function page(ancestorOrigins: string[] | undefined, hostOrigins: string[]) {
  vi.stubGlobal("location", ancestorOrigins ? { ancestorOrigins } : {});
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ hostOrigins })));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("connectEndpoint: the welcome's origin", () => {
  // A refused welcome ends in the timeout; an accepted one goes on to wait for the host on its port.
  async function welcomed(w: ReturnType<typeof embedded>) {
    const outcome = await Promise.race([
      connectEndpoint({ parent: w.parent, self: w.self, timeoutMs: 100 }).then(() => "connected", (e: Error) => e.message),
      new Promise((r) => setTimeout(() => r("welcomed"), 300)),
    ]);
    return { outcome };
  }

  test("a masked ancestor origin (Firefox, referrerpolicy no-referrer) leaves the check to env.json", async () => {
    page(["null"], [HOST]);
    expect((await welcomed(embedded(HOST))).outcome).toBe("welcomed");
  });

  test("a masked ancestor origin does not let in an origin env.json does not list", async () => {
    page(["null"], [HOST]);
    expect((await welcomed(embedded("https://evil.test"))).outcome).toMatch(/no Graft host answered/);
  });

  test("an ancestor origin the browser gives must match the welcome", async () => {
    page(["https://other.test"], [HOST, "https://other.test"]);
    expect((await welcomed(embedded(HOST))).outcome).toMatch(/no Graft host answered/);
    page([HOST], [HOST]);
    expect((await welcomed(embedded(HOST))).outcome).toBe("welcomed");
  });
});
