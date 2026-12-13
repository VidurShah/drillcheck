import { join, relative } from "node:path";
import { z } from "zod";
import { type Caption, fmt, humanize, parseRange } from "./caption";
import { extractFrame } from "./ffmpeg";
import { geminiJson, imagePart, type Part } from "./gemini";
import type { CheckResult } from "./store";
import { evaluate, extractPose, type Metric, PRIMITIVES, series } from "./technique";
import { writeFile } from "node:fs/promises";

const PASS_CONFIDENCE = 0.6;
// Geometric gate: an actor shorter than this fraction of the frame is too small to verify,
// whatever the model claims. Stops "a few pixels near the stage = conductor walking".
export const MIN_ACTOR_HEIGHT = 0.15;

// Canary checks: actions that are NOT in the script. If the verifier claims one is visible,
// it is hallucinating on this clip and its other verdicts cannot be trusted.
const CANARIES = [
  "A dog runs across the floor from one side of the frame to the other",
  "A person rides a bicycle through the scene",
  "Someone throws a red ball into the air and catches it",
  "A person carries a tall ladder across the frame",
  "Someone opens a large umbrella",
];

interface CheckSpec {
  scene?: boolean; // a scene fact (hazard visible, fire out), not a person's action: no actor-size gate
  action: string;
  range: string;
  times: number[];
  window: [number, number];
  technique: string[];
}

/** Every contained action in the script becomes a check, sampled at its own timestamps. */
export function checksFor(c: Caption, seconds: number): CheckSpec[] {
  const specs: CheckSpec[] = [];
  for (const e of c.events) {
    const items = e.contained_actions.length
      ? e.contained_actions.map((a) => ({ text: a.action, range: a.time_range_sec, technique: a.technique ?? [] }))
      : [{ text: e.event_description, range: e.time_range_sec, technique: [] as string[] }];
    for (const it of items) {
      const r = parseRange(it.range);
      if (!r) continue;
      const [a, b] = r;
      const clamp = (t: number) => Math.min(Math.max(t, 0), seconds - 0.05);
      specs.push({
        action: humanize(it.text, c.subjects_lifecycle),
        range: it.range,
        times: [a + 0.2 * (b - a), (a + b) / 2, b - 0.15 * (b - a)].map(clamp),
        window: [a, b],
        technique: it.technique.filter((t) => t in PRIMITIVES),
      });
    }
  }
  return specs;
}

const zVerdict = z.object({
  checks: z.array(
    z.object({
      index: z.number().int(),
      where: z.string(),
      box_2d: z.array(z.number()).length(4).nullable(),
      change_across_frames: z.string(),
      visible: z.boolean(),
      confidence: z.number(),
      reason: z.string(),
    }),
  ),
  continuity: z.object({ ok: z.boolean(), reason: z.string() }),
  artifacts: z.object({ severe: z.boolean(), reason: z.string() }),
});

/** Gemini box_2d [ymin,xmin,ymax,xmax] (0-1000, occasionally 0-1) -> [x0,y0,x1,y1] in 0-1. */
export function toBox(b: number[] | null): number[] | null {
  if (!b) return null;
  const scale = b.every((n) => n <= 1) ? 1 : 1000;
  const [ymin, xmin, ymax, xmax] = b.map((n) => Math.min(1, Math.max(0, n / scale)));
  return ymax > ymin && xmax > xmin ? [xmin, ymin, xmax, ymax] : null;
}

export async function verifyClip(opts: {
  video: string;
  caption: Caption;
  seconds: number;
  reference: string; // the start frame this clip was rendered from
  sceneChecks?: { text: string; when: "throughout" | "end" }[];
  outDir: string;
  runRoot: string;
}) {
  const real = checksFor(opts.caption, opts.seconds);
  const T = opts.seconds;
  for (const sc of opts.sceneChecks ?? [])
    real.push({
      scene: true,
      action: `SCENE: ${sc.text}`,
      range: sc.when === "end" ? `${fmt(T - 1)} to ${T}` : `0 to ${T}`,
      times: sc.when === "end" ? [T - 0.9, T - 0.5, T - 0.1] : [0.4, T / 2, T - 0.2],
      window: sc.when === "end" ? [T - 1, T] : [0, T],
      technique: [],
    });
  const canarySlot = Math.floor(Math.random() * (real.length + 1));
  const canaryAt = real[Math.min(canarySlot, real.length - 1)]?.times ?? [0.5, opts.seconds / 2, opts.seconds - 0.5];
  const specs: (CheckSpec & { canary?: boolean })[] = [...real];
  specs.splice(canarySlot, 0, {
    action: CANARIES[Math.floor(Math.random() * CANARIES.length)],
    range: "anywhere",
    times: canaryAt,
    window: [0, opts.seconds],
    technique: [],
    canary: true,
  });
  const parts: Part[] = [
    {
      text:
        `You are a strict reviewer of AI-generated SAFETY TRAINING video. A trainee will copy what they see, ` +
        `so only mark an action visible if the frames clearly show it being performed as described. ` +
        `Plausible-but-not-shown = NOT visible. If an action involves an object (a pin, nozzle, hose, handle, box, fire), that ` +
        `object must be visible and in the described position or state; a person merely holding the tool does not count. ` +
        `Checks starting with "SCENE:" are facts about the scene, not a person: judge them directly (box_2d may be null).\n\nREFERENCE: the scene the clip started from.`,
    },
    await imagePart(opts.reference),
  ];

  const framePaths: string[][] = [];
  for (const [i, s] of specs.entries()) {
    parts.push({ text: `\nCHECK ${i}: "${s.action}" (scripted at ${s.range}s). Frames:` });
    const paths: string[] = [];
    for (const [j, t] of s.times.entries()) {
      const p = join(opts.outDir, `check${i}_${j}.jpg`);
      await extractFrame(opts.video, t, p, 1024);
      paths.push(p);
      parts.push({ text: `[check ${i}, t=${fmt(t)}s]` }, await imagePart(p));
    }
    framePaths.push(paths);
  }
  parts.push({
    text:
      `\nFor each CHECK, first fill "where": where in the frame the acting person is (e.g. "left third, near the column") or "no such person visible". ` +
      `Then "box_2d": the acting person's bounding box in that check's LAST frame as [ymin, xmin, ymax, xmax] on a 0-1000 scale, or null if you cannot find them. ` +
      `Then "change_across_frames": what concretely changes between that check's frames (pose, position, object state). ` +
      `Only then decide visible (bool), confidence (0-1) and a short reason. If you cannot locate the person or name a concrete change ` +
      `that matches the action, visible MUST be false. Some checks describe things that are not in this clip; say so.\n` +
      `continuity.ok: is this the same location as REFERENCE, with any people keeping the same appearance?\n` +
      `artifacts.severe: melting bodies, extra limbs, objects morphing, or anything that would teach the wrong thing.\n` +
      `Return {"checks":[{"index","where","box_2d","change_across_frames","visible","confidence","reason"}],"continuity":{"ok","reason"},"artifacts":{"severe","reason"}}`,
  });

  const v = await geminiJson(parts, zVerdict, { temperature: 0 });
  const canaryVerdict = v.checks.find((c) => c.index === canarySlot);
  const canary = {
    action: specs[canarySlot].action,
    tripped: !!canaryVerdict?.visible,
    reason: canaryVerdict?.reason ?? "no verdict",
  };
  const checks: CheckResult[] = specs.flatMap((s, i) => {
    if (s.canary) return [];
    const r = v.checks.find((c) => c.index === i);
    const box = toBox(r?.box_2d ?? null);
    const height = box ? box[3] - box[1] : 0;
    const tooSmall = !s.scene && !!r?.visible && height < MIN_ACTOR_HEIGHT;
    return [{
      index: i < canarySlot ? i : i - 1,
      action: s.action,
      range: s.range,
      visible: !!r?.visible && !tooSmall,
      modelSaidVisible: !!r?.visible,
      confidence: r?.confidence ?? 0,
      reason: tooSmall
        ? `actor is ${box ? Math.round(height * 100) + "% of frame height" : "not localized"} (< ${MIN_ACTOR_HEIGHT * 100}%): too small to verify; camera must get closer`
        : (r?.reason ?? "no verdict returned"),
      box: box ?? undefined,
      actorHeight: box ? height : undefined,
      frames: framePaths[i].map((p) => relative(opts.runRoot, p)),
      evidence: r ? `${r.where} — ${r.change_across_frames}` : undefined,
    }];
  });

  // ---- measured technique: pose estimation over each check's own time window ----
  const needsPose = checks.some((_, i) => real[i].technique.length);
  if (needsPose) {
    try {
      const anchor = checks.find((c) => c.box)?.box;
      const frames = await extractPose(opts.video, anchor);
      await writeFile(join(opts.outDir, "pose.json"), JSON.stringify(frames));
      checks.forEach((c, i) => {
        const spec = real[i];
        if (!spec.technique.length) return;
        const res = evaluate(frames, spec.window, spec.technique);
        c.technique = {
          ...res,
          window: spec.window,
          series: series(frames, res.rules.map((r) => r.metric as Metric)),
        };
        if (!res.pass && c.visible) {
          c.visible = false;
          const failed = res.rules.filter((r) => !r.pass);
          c.reason = res.measurable
            ? `measured technique failed: ${failed.map((r) => `${r.label}, measured ${r.measured}`).join("; ")}`
            : (c.actorHeight ?? 0) > 0.8
              ? "technique not measurable: the body is cropped (legs or head out of frame); pull the camera back so the whole body is visible"
              : "technique not measurable: the body is too small or occluded for pose estimation; move closer with the whole body in frame";
        }
      });
    } catch (err) {
      checks.forEach((c, i) => {
        if (real[i].technique.length && c.visible) {
          c.visible = false;
          c.reason = `pose estimation failed: ${String(err).slice(0, 160)}`;
        }
      });
    }
  }

  const base = checks.length
    ? checks.reduce((s, c) => s + (c.visible ? c.confidence : 0), 0) / checks.length
    : 0;
  // A tripped canary means this verdict is untrustworthy: score 0, never passes.
  const score = canary.tripped ? 0 : base * (v.continuity.ok ? 1 : 0.5) * (v.artifacts.severe ? 0.6 : 1);
  const passed =
    !canary.tripped &&
    checks.every((c) => c.visible && c.confidence >= PASS_CONFIDENCE) &&
    v.continuity.ok &&
    !v.artifacts.severe;
  return { checks, continuity: v.continuity, artifacts: v.artifacts, canary, score, passed };
}
