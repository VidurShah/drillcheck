import { loadRun } from "@/lib/store";

export async function GET(_req: Request, ctx: RouteContext<"/api/runs/[id]">) {
  const { id } = await ctx.params;
  if (!/^[\w-]+$/.test(id)) return Response.json({ error: "bad id" }, { status: 400 });
  const run = loadRun(id);
  if (!run) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json(run, { headers: { "cache-control": "no-store" } });
}
