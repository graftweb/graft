import { afterEach, expect, test } from "vitest";
import { harness, sleep, type Harness } from "./rpc-harness.js";

let h: Harness;
afterEach(() => h?.close());

async function text(rs: ReadableStream): Promise<string> {
  const reader = rs.getReader();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out;
    out += typeof value === "string" ? value : new TextDecoder().decode(value as Uint8Array);
  }
}

const streamOf = (...parts: string[]) =>
  new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(new TextEncoder().encode(p));
      c.close();
    },
  });

test("a host method returns a readable stream to an app", async () => {
  h = harness();
  h.router.expose("files.read", () => streamOf("hello ", "world"));
  const app = await h.instance("com.acme.crm", "b1").open();
  const rs = (await app.call("host", "files.read")) as ReadableStream;
  expect(rs).toBeInstanceOf(ReadableStream);
  expect(await text(rs)).toBe("hello world");
});

test("an app hands a readable to another app, and a writable to the host", async () => {
  h = harness();
  const b = await h.instance("com.acme.crm", "b1").open();
  const a = await h.instance("com.acme.report", "a1").open();
  b.expose("crm.count", async (rs: ReadableStream) => (await text(rs)).length, { allow: "*" });
  await sleep(5);
  await expect(a.call("com.acme.crm", "crm.count", streamOf("abc", "de"))).resolves.toBe(5);

  h.router.expose("files.export", async (ws: WritableStream) => {
    const w = ws.getWriter();
    await w.write(new TextEncoder().encode("csv,"));
    await w.write(new TextEncoder().encode("data"));
    await w.close();
    return "done";
  });
  const got: string[] = [];
  const sink = new WritableStream({ write: (c) => { got.push(new TextDecoder().decode(c as Uint8Array)); } });
  await expect(a.call("host", "files.export", sink)).resolves.toBe("done");
  await sleep(10);
  expect(got.join("")).toBe("csv,data");
});

test("a stream from a document that goes away fails with E_DISCONNECTED", async () => {
  h = harness();
  const inst = h.instance("com.acme.crm", "b1");
  const doc = await inst.open();
  let consumed: Promise<unknown> | undefined;
  h.router.expose("files.upload", (rs: ReadableStream) => {
    consumed = text(rs).catch((e) => e);
    return "accepted";
  });
  const endless = new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(4)) }, { highWaterMark: 0 });
  await expect(doc.call("host", "files.upload", endless)).resolves.toBe("accepted");
  await sleep(10);
  await inst.open(); // a new document replaces the one that streams
  await expect(consumed).resolves.toMatchObject({ code: "E_DISCONNECTED" });
});
