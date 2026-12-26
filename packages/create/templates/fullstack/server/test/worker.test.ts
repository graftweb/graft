import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createTestEnv, type TestEnv } from "@graftweb/rootstock/testing";
import type { Env } from "../rootstock-env";
import worker from "../src/worker";

let t: TestEnv<Env>;
beforeEach(async () => (t = await createTestEnv<Env>({ dir: fileURLToPath(new URL("..", import.meta.url)) })));
afterEach(() => t.close());

it("keeps notes per user", async () => {
  const added = await t.fetch(worker, "/notes", { method: "POST", body: JSON.stringify({ text: "hi" }), principal: { userId: "alice" } });
  expect(added.status).toBe(201);
  const alice = await t.fetch(worker, "/notes", { principal: { userId: "alice" } });
  expect(await alice.json()).toEqual({ notes: [{ id: 1, text: "hi" }] });
  const bob = await t.fetch(worker, "/notes", { principal: { userId: "bob" } });
  expect(await bob.json()).toEqual({ notes: [] });
});

it("needs the scope and a signed-in user", async () => {
  expect((await t.fetch(worker, "/notes", { principal: { scopes: ["notes.write"] } })).status).toBe(403);
  expect((await t.fetch(worker, "/notes", { principal: "anonymous" })).status).toBe(401);
});
