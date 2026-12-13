import { rm } from "node:fs/promises";
import { captionRun } from "@/lib/captions";
import { loadRun, runDir, runs, save } from "@/lib/store";

const isId = (id: string) => /^[\w-]+$/.test(id);

export async function GET(_req: Request, ctx: RouteContext<"/api/runs/[id]">) {
  const { id } = await ctx.params;
  if (!isId(id)) return Response.json({ error: "bad id" }, { status: 400 });
  const run = loadRun(id);
  if (!run) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json(run, { headers: { "cache-control": "no-store" } });
}

/** Delete a run and all of its files. Refuses while the run is still in progress. */
export async function DELETE(_req: Request, ctx: RouteContext<"/api/runs/[id]">) {
  const { id } = await ctx.params;
  if (!isId(id)) return Response.json({ error: "bad id" }, { status: 400 });
  const run = loadRun(id);
  if (!run) return Response.json({ error: "not found" }, { status: 404 });
  if (runs.has(id) && run.status !== "done" && run.status !== "error")
    return Response.json({ error: "run is still in progress" }, { status: 409 });
  runs.delete(id);
  await rm(runDir(id), { recursive: true, force: true });
  return new Response(null, { status: 204 });
}

/** (Re)generate captions for a finished run, e.g. one made before captions existed. */
export async function POST(_req: Request, ctx: RouteContext<"/api/runs/[id]">) {
  const { id } = await ctx.params;
  if (!isId(id)) return Response.json({ error: "bad id" }, { status: 400 });
  const run = loadRun(id);
  if (!run?.final) return Response.json({ error: "run has no final video" }, { status: 400 });
  const root = runDir(id);
  run.cues = await captionRun(run, root);
  run.captioned = "final_captioned.mp4";
  save(run);
  return Response.json({ ok: true, cues: run.cues.length });
}
