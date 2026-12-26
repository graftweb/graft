// The backend: each user's notes in the app's SQL database. The gateway has checked the token and computed
// ctx.principal; the router checks the scope and the signed-in user, and the queries are scoped to that user.
import { defineWorker, RootstockError, router } from "@graftweb/rootstock";
import type { Env } from "../rootstock-env";

const api = router<Env>()
  .get("/notes", { scope: "notes.read", user: true }, async (_request, env, ctx) => {
    const { results } = await env.DB.prepare("SELECT id, text FROM notes WHERE user_id = ? ORDER BY id DESC LIMIT 100").bind(ctx.principal.userId!).all();
    return Response.json({ notes: results });
  })
  .post("/notes", { scope: "notes.write", user: true }, async (request, env, ctx) => {
    const { text } = (await request.json()) as { text?: unknown };
    if (typeof text !== "string" || !text.trim() || text.length > 10_000) throw new RootstockError("E_REQUEST_INVALID", "text must be a non-empty string of at most 10000 characters");
    const row = await env.DB.prepare("INSERT INTO notes (user_id, text) VALUES (?, ?) RETURNING id").bind(ctx.principal.userId!, text).first<{ id: number }>();
    return Response.json(row, { status: 201 });
  });

export default defineWorker<Env>({
  fetch: api.fetch,
  // The smoke check of a new deployment, before it takes traffic: throwing keeps the active one.
  async health(_event, env) {
    await env.DB.prepare("SELECT count(*) FROM notes").first();
  },
});
