import { randomUUID } from "node:crypto";
import { cp } from "node:fs/promises";
import { relative, sep } from "node:path";
import { runPipeline } from "@/lib/pipeline";
import { isFinished, loadRun, type RunState, runDir, runs, save } from "@/lib/store";

/**
 * Start a new run from a middle step of a finished/stopped run: steps before it are kept exactly
 * (same clips), steps from it onward are re-rendered. Optional reviewer feedback for that step.
 * Body: {"fromStep": 1-based, "feedback"?: string}
 */
export async function POST(req: Request, ctx: RouteContext<"/api/runs/[id]/fork">) {
  const { id } = await ctx.params;
  if (!/^[\w-]+$/.test(id)) return Response.json({ error: "bad id" }, { status: 400 });
  const src = loadRun(id);
  if (!src) return Response.json({ error: "not found" }, { status: 404 });
  if (!isFinished(src.status)) return Response.json({ error: "stop the run first" }, { status: 409 });
  const body = await req.json().catch(() => ({}));
  const k = Number(body.fromStep);
  const feedback = typeof body.feedback === "string" ? body.feedback.trim().slice(0, 1000) : "";
  if (!Number.isInteger(k) || k < 1 || k > src.steps.length)
    return Response.json({ error: `fromStep must be 1-${src.steps.length}` }, { status: 400 });
  const missing = src.steps.slice(0, k - 1).find((s) => !s.chosen);
  if (missing) return Response.json({ error: `step ${missing.index + 1} has no finished clip to keep` }, { status: 400 });

  const newId = randomUUID().slice(0, 8);
  const from = runDir(id);
  // copy the photo, landmarks and the kept steps' files; not later steps or the old final video
  await cp(from, runDir(newId), {
    recursive: true,
    filter: (p) => {
      const top = relative(from, p).split(sep)[0];
      const m = /^step(\d+)$/.exec(top);
      if (m) return Number(m[1]) < k;
      return !/^(final|concat|captions|cap_\d+\.txt|state\.json)/.test(top);
    },
  });

  const run: RunState = structuredClone(src);
  Object.assign(run, {
    id: newId,
    createdAt: Date.now(),
    status: "rendering",
    parent: { id, fromStep: k },
    logs: [{ t: Date.now(), msg: `started from step ${k} of run ${id}; ${k === 1 ? "no steps" : k === 2 ? "step 1" : `steps 1-${k - 1}`} kept${feedback ? `; feedback: "${feedback}"` : ""}` }],
    final: undefined,
    captioned: undefined,
    cues: undefined,
    report: undefined,
    error: undefined,
  });
  for (const s of run.steps.slice(k - 1)) {
    Object.assign(s, { status: "pending", candidates: [], chosen: undefined, attempts: 0, startFrame: undefined });
    if (s.index === k - 1) {
      s.history = [];
      if (feedback) s.feedback = [...(s.feedback ?? []), feedback];
    } else s.feedback = undefined; // feedback belongs to the take it was written about
  }
  runs.set(newId, run);
  save(run);
  void runPipeline(run);
  return Response.json({ id: newId });
}
