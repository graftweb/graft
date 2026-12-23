import { describe, expect, test } from "vitest";
import { GraftError, StreamSet, decodeStreams, encodeStreams, pipePortTo, pumpReadable, readableFromPort, writableToPort } from "../src/index.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function readAll(rs: ReadableStream): Promise<unknown[]> {
  const out: unknown[] = [];
  const reader = rs.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out;
    out.push(value);
  }
}

describe("PortStream", () => {
  test("bytes arrive whole, split to chunkSize", async () => {
    const { port1, port2 } = new MessageChannel();
    const source = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
        c.enqueue("text");
        c.close();
      },
    });
    void pumpReadable(source, port1, { chunkSize: 4 });
    const chunks = await readAll(readableFromPort(port2));
    const bytes = chunks.filter((c): c is Uint8Array => c instanceof Uint8Array);
    expect(bytes.map((b) => b.byteLength)).toEqual([4, 4, 2]);
    expect([...bytes.flatMap((b) => [...b])]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(chunks.at(-1)).toBe("text");
  });

  test("a slow reader holds the producer back to the window", async () => {
    const { port1, port2 } = new MessageChannel();
    let pulled = 0;
    const source = new ReadableStream(
      {
        pull(c) {
          pulled++;
          c.enqueue(new Uint8Array(16));
        },
      },
      { highWaterMark: 0 },
    );
    void pumpReadable(source, port1);
    const rs = readableFromPort(port2, { window: 3 });
    await sleep(50);
    // window chunks in flight or queued at the reader, plus the one the pump holds
    expect(pulled).toBeLessThanOrEqual(5);
    const reader = rs.getReader();
    for (let i = 0; i < 10; i++) await reader.read();
    await sleep(20);
    expect(pulled).toBeGreaterThanOrEqual(10);
    expect(pulled).toBeLessThanOrEqual(15);
    await reader.cancel();
  });

  test("cancelling the reader cancels the source", async () => {
    const { port1, port2 } = new MessageChannel();
    let cancelled: unknown;
    const source = new ReadableStream({ pull: (c) => c.enqueue(1), cancel: (r) => { cancelled = r; } }, { highWaterMark: 0 });
    void pumpReadable(source, port1);
    const reader = readableFromPort(port2).getReader();
    await reader.read();
    await reader.cancel("enough");
    await sleep(20);
    expect(cancelled).toBeInstanceOf(GraftError);
    expect((cancelled as GraftError).message).toBe("enough");
  });

  test("an error of the source reaches the reader", async () => {
    const { port1, port2 } = new MessageChannel();
    const source = new ReadableStream({ start(c) { c.enqueue(1); c.error(new TypeError("broken source")); } });
    void pumpReadable(source, port1);
    await expect(readAll(readableFromPort(port2))).rejects.toMatchObject({ code: "E_REMOTE", message: "broken source" });
  });

  test("a writable on the other side of a port", async () => {
    const { port1, port2 } = new MessageChannel();
    const got: unknown[] = [];
    const sink = new WritableStream({ write: (c) => { got.push(c); } });
    const done = pipePortTo(port1, sink);
    const w = writableToPort(port2).getWriter();
    await w.write("a");
    await w.write(new Uint8Array([1]));
    await w.close();
    await done;
    expect(got[0]).toBe("a");
    expect([...(got[1] as Uint8Array)]).toEqual([1]);
  });

  test("failAll ends open streams with E_DISCONNECTED", async () => {
    const { port2 } = new MessageChannel();
    const set = new StreamSet();
    const reader = readableFromPort(port2, { set }).getReader();
    const read = reader.read();
    await sleep(5);
    expect(set.size).toBe(1);
    set.failAll();
    await expect(read).rejects.toMatchObject({ code: "E_DISCONNECTED" });
    expect(set.size).toBe(0);
  });

  test("streams in values are replaced by ports and come back as streams; buffers move", async () => {
    const buf = new Uint8Array([7, 8, 9]);
    const source = new ReadableStream({ start(c) { c.enqueue(buf); c.close(); } });
    const xs: Transferable[] = [];
    const encoded = encodeStreams({ name: "f", body: source }, xs);
    expect(xs).toHaveLength(1);
    const { port1, port2 } = new MessageChannel();
    port2.addEventListener("message", (e) => port1.postMessage(e.data)); // keep both ends alive
    const cloned = structuredClone(encoded, { transfer: xs }) as { name: string; body: unknown };
    const decoded = decodeStreams(cloned) as { name: string; body: ReadableStream };
    expect(decoded.name).toBe("f");
    const chunks = await readAll(decoded.body);
    expect([...(chunks[0] as Uint8Array)]).toEqual([7, 8, 9]);
    expect(buf.byteLength).toBe(0);
    port1.close();
    port2.close();
  });
});
