import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadRun, runDir } from "@/lib/store";
import { verifyClip } from "@/lib/verify";

/**
 * Re-check a step's chosen clip with the current verifier (no rendering).
 * Body: {"step": 1-based index}. The result is returned and saved next to the clip; the run itself is unchanged.
 */
export async function POST(req: Request, ctx: RouteContext<"/api/runs/[id]/reverify">) {
  const { id } = await ctx.params;
  if (!/^[\w-]+$/.test(id)) return Response.json({ error: "bad id" }, { status: 400 });
  const run = loadRun(id);
  if (!run) return Response.json({ error: "not found" }, { status: 404 });
  const n = Number((await req.json().catch(() => ({}))).step);
  const step = run.steps[n - 1];
  const cand = step?.candidates.find((c) => c.id === step.chosen);
  if (!step || !cand?.video || !step.startFrame) return Response.json({ error: "no chosen clip for that step" }, { status: 400 });

  const root = runDir(id);
  const outDir = join(root, `step${n}`, cand.id, `reverify-${Date.now()}`);
  await mkdir(outDir, { recursive: true });
  let result;
  try {
    result = await verifyClip({
    video: join(root, cand.video),
    caption: step.caption, // the chosen take always comes from the latest script (a repair only runs if every take failed)
    seconds: step.seconds,
    reference: join(root, step.startFrame),
    sceneChecks: step.sceneChecks,
    landmarks: (run.landmarks ?? []).map((l) => ({ ...l, crop: join(root, l.crop) })),
    outDir,
    runRoot: root,
    });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
  await writeFile(join(outDir, "result.json"), JSON.stringify(result, null, 2));
  return Response.json(result);
}
