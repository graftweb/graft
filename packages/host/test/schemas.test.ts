import { afterEach, describe, expect, test } from "vitest";
import { checkSchemas, defineContract, method, type StandardSchemaV1 } from "@graftweb/protocol";
import { makeRemote } from "../src/remote.js";
import { harness, type Harness } from "./rpc-harness.js";

/** A Standard Schema without a library: a number, or a numeric string turned into one; async when asked. */
const num = (async = false): StandardSchemaV1<unknown, number> => ({
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (v) => {
      const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
      const r = typeof n === "number" && Number.isFinite(n) ? { value: n } : { issues: [{ message: "not a number", path: [] }] };
      return async ? Promise.resolve(r) : r;
    },
  },
});
const order: StandardSchemaV1<unknown, { id: string }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (v) =>
      typeof (v as { id?: unknown })?.id === "string" ? { value: v as { id: string } } : { issues: [{ message: "id must be a string", path: [{ key: "id" }] }] },
  },
};

const Erp = defineContract("erp", {
  methods: {
    add: method<(a: number, b: number) => number>({ args: [num(), num(true)] }),
    getOrder: method<(id: string) => { id: string }>({ returns: order }),
  },
});

let h: Harness;
afterEach(() => h?.close());

describe("checkSchemas", () => {
  test("outputs, issues with where they are, asynchronous schemas", async () => {
    await expect(checkSchemas("erp.add", "args", [num(), undefined, num(true)], ["1", "x", 2])).resolves.toEqual([1, "x", 2]);
    const e = await checkSchemas("erp.add", "args", [num(), num(true)], [1, "x"]).catch((e) => e);
    expect(e).toMatchObject({ code: "E_SERIALIZE", detail: { issues: [{ at: "args[1]", message: "not a number" }] } });
    const r = await checkSchemas("erp.getOrder", "result", [order], [{ id: 1 }]).catch((e) => e);
    expect(r).toMatchObject({ code: "E_SERIALIZE", message: "the result of 'erp.getOrder' does not match the contract", detail: { issues: [{ at: "result", path: ["id"] }] } });
  });
});

describe("contracts with schemas, between the host and an app", () => {
  test("the host checks the arguments of its contract methods; the implementation gets the schemas' outputs", async () => {
    h = harness();
    const seen: unknown[] = [];
    h.router.expose(Erp, { add: (a: number, b: number) => { seen.push([a, b]); return a + b; }, getOrder: (id: string) => ({ id }) });
    const ep = await h.instance("com.acme.crm", "i1").open();
    await expect(ep.remote("host", Erp).add("2" as never, 3)).resolves.toBe(5);
    expect(seen).toEqual([[2, 3]]);
    const e = await ep.call("host", "erp.add", 1, "x").catch((e) => e);
    expect(e).toMatchObject({ code: "E_SERIALIZE", detail: { issues: [{ at: "args[1]", message: "not a number" }] } });
    expect(seen).toHaveLength(1);
  });

  test("an app checks the arguments of its contract methods, and the results it gets through a contract", async () => {
    h = harness();
    const ep = await h.instance("com.acme.crm", "i1").open();
    ep.expose(Erp, { add: (a: number, b: number) => a + b, getOrder: (id: string) => ({ id: Number(id) }) as never });
    ep.ready();
    await expect(h.router.call("com.acme.crm", "erp.add", ["4", 1])).resolves.toBe(5);
    await expect(h.router.call("com.acme.crm", "erp.add", [{}, 1])).rejects.toMatchObject({ code: "E_SERIALIZE" });
    // The app's own remote checks what comes back; a plain call does not.
    const other = await h.instance("com.acme.crm", "i2").open();
    await expect(other.call({ app: "com.acme.crm", instance: "i1" }, "erp.getOrder", "7")).resolves.toEqual({ id: 7 });
    await expect(other.remote({ app: "com.acme.crm", instance: "i1" }, Erp).getOrder("7")).rejects.toMatchObject({ code: "E_SERIALIZE", detail: { issues: [{ at: "result" }] } });
  });

  test("the host's remotes check results against the contract", async () => {
    const remote = makeRemote(async (m) => (m === "erp.getOrder" ? { id: 3 } : 0), Erp);
    await expect(remote.getOrder("3")).rejects.toMatchObject({ code: "E_SERIALIZE" });
    await expect(remote.add.with({ timeoutMs: 10 })(1, 2)).resolves.toBe(0);
    const fine = makeRemote(async () => ({ id: "3" }), Erp);
    await expect(fine.getOrder("3")).resolves.toEqual({ id: "3" });
  });
});
