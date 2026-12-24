import { afterEach, describe, expect, test, vi } from "vitest";
import type { Endpoint } from "../../app/src/rpc/index.js";
import type { ChannelEvent } from "../src/rpc/index.js";
import { harness, sleep, type Harness } from "./rpc-harness.js";

let h: Harness;
afterEach(() => {
  vi.restoreAllMocks();
  h?.close();
});

/** Makes a document stop answering, as a stuck main thread does; resume() answers the ping it got meanwhile. */
function stall(ep: Endpoint) {
  const link = (ep as unknown as { link: { send(m: unknown, ...rest: unknown[]): void } }).link;
  const send = link.send.bind(link);
  let stuck = true;
  link.send = (m, ...rest) => { if (!stuck) send(m, ...rest); };
  return { resume() { stuck = false; send({ t: "pong" }); } };
}

function watch(id: string) {
  const events: ChannelEvent[] = [];
  h.router.onChannel(id, (e) => { if (e.type === "unresponsive" || e.type === "responsive") events.push(e); });
  return events;
}

describe("watchdog", () => {
  test("a document that leaves a ping unanswered for watchdogMs is unresponsive, then responsive again", async () => {
    h = harness({ heartbeatMs: 10, watchdogMs: 60 });
    const events = watch("i1");
    const ep = await h.instance("com.acme.crm", "i1").open();
    const doc = stall(ep);
    await sleep(40);
    expect(events).toEqual([]);
    await sleep(120);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "unresponsive", instanceId: "i1", docSeq: 1 });
    expect((events[0] as { silentMs: number }).silentMs).toBeGreaterThanOrEqual(60);
    expect(h.router.stats().channelList?.[0]?.unresponsive).toBe(true);
    await sleep(40);
    expect(events).toHaveLength(1);
    doc.resume();
    await sleep(5);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ type: "responsive", instanceId: "i1" });
    expect((events[1] as { silentMs: number }).silentMs).toBeGreaterThanOrEqual(150);
    expect(h.router.stats().channelList?.[0]?.unresponsive).toBe(false);
  });

  test("a document that answers its pings is never reported", async () => {
    h = harness({ heartbeatMs: 10, watchdogMs: 60 });
    const events = watch("i1");
    await h.instance("com.acme.crm", "i1").open();
    await sleep(150);
    expect(events).toEqual([]);
  });

  test("a stuck worker of an app (an aux channel) is not reported", async () => {
    h = harness({ heartbeatMs: 10, watchdogMs: 30 });
    const events = watch("i1");
    const a = h.instance("com.acme.crm", "i1");
    const ep = await a.open();
    stall(await a.aux(ep));
    await sleep(100);
    expect(events).toEqual([]);
    expect(h.router.stats().channelList?.find((c) => c.aux)?.unresponsive).toBe(true);
  });

  test("when this page's timers ran late, it asks again instead of judging", async () => {
    h = harness({ heartbeatMs: 10, watchdogMs: 60 });
    const events = watch("i1");
    const ep = await h.instance("com.acme.crm", "i1").open();
    stall(ep);
    await sleep(30);
    // The computer slept for ten minutes: the next beat comes long after the previous one.
    const real = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => real() + 600_000);
    await sleep(40);
    expect(events).toEqual([]);
    await sleep(120);
    expect(events.map((e) => e.type)).toEqual(["unresponsive"]);
  });

  test("watchdogMs 0 reports nothing", async () => {
    h = harness({ heartbeatMs: 10, watchdogMs: 0 });
    const events = watch("i1");
    stall(await h.instance("com.acme.crm", "i1").open());
    await sleep(100);
    expect(events).toEqual([]);
  });
});
