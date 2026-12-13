import { loadRun, log, stops } from "@/lib/store";

/** Stop a run in progress. Finished steps are kept; no new generations are submitted. */
export async function POST(_req: Request, ctx: RouteContext<"/api/runs/[id]/stop">) {
  const { id } = await ctx.params;
  const ctl = stops.get(id);
  const run = loadRun(id);
  if (!ctl || !run) return Response.json({ error: "run is not in progress" }, { status: 409 });
  if (!ctl.signal.aborted) {
    log(run, "stop requested");
    ctl.abort();
  }
  return Response.json({ ok: true });
}
