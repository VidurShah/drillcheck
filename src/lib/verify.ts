import { join, relative } from "node:path";
import { z } from "zod";
import { type Caption, fmt, humanize, parseRange } from "./caption";
import { cropRegion, extractFrame } from "./ffmpeg";
import { geminiJson, imagePart, type Part } from "./gemini";
import type { CheckResult, Landmark, SceneCheck } from "./store";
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
  landmark?: { name: string; crop: string };
  endState?: boolean; // judged against the clip's first frame: the described result must be reached, not already there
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
      fine_detail: z.boolean().optional().default(false),
      end_state: z
        .array(z.object({ object: z.string(), before: z.string(), after: z.string(), as_required: z.boolean() }))
        .nullable()
        .optional(),
      focus_box_2d: z.array(z.number()).length(4).nullable().optional(),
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
  sceneChecks?: SceneCheck[];
  landmarks?: Landmark[]; // crop paths absolute
  reviewerNotes?: string[]; // human feedback on a previous take: the new clip must fix each
  outDir: string;
  runRoot: string;
}) {
  const real = checksFor(opts.caption, opts.seconds);
  const T = opts.seconds;
  for (const sc of opts.sceneChecks ?? []) {
    const lm = sc.landmark ? opts.landmarks?.find((l) => l.id === sc.landmark) : undefined;
    real.push({
      landmark: lm ? { name: lm.name, crop: lm.crop } : undefined,
      endState: sc.when === "end",
      scene: true,
      action: `SCENE: ${sc.text}`,
      range: sc.when === "end" ? `${fmt(T - 1)} to ${T}` : `0 to ${T}`,
      times: sc.when === "end" ? [T - 0.9, T - 0.5, T - 0.1] : [0.4, T / 2, T - 0.2],
      window: sc.when === "end" ? [T - 1, T] : [0, T],
      technique: [],
    });
  }
  for (const note of opts.reviewerNotes ?? [])
    real.push({
      scene: true,
      action: `FIXED: ${note}`,
      range: `0 to ${T}`,
      times: [0.2 * T, 0.55 * T, T - 0.2],
      window: [0, T],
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
        `Checks starting with "SCENE:" are facts about the scene, not a person: judge them directly (box_2d may be null). ` +
        `Some checks come with a LANDMARK crop from the original photo: the check passes only if it happens at THAT object, in its ` +
        `place in the room; a similar-looking object elsewhere, or one that newly appeared, does NOT count. ` +
        `Checks starting with "FIXED:" quote a human reviewer's complaint about an earlier take: visible = true only if THIS clip ` +
        `clearly no longer has that problem. ` +
        `END-STATE checks show a BEFORE frame and AFTER frames: fill "end_state" with one entry per object the check names ` +
        `(each bottle, the sash, the stool, the person...): its state/position BEFORE, its state/position AFTER, and ` +
        `as_required = whether the AFTER state matches what the check says. Be literal: if the check says two objects are on ` +
        `the shelf, look for each one separately; an object still in its BEFORE place when it should have moved is false.\n\nREFERENCE: the scene the clip started from.`,
    },
    await imagePart(opts.reference),
  ];

  const beforePath = join(opts.outDir, "before.jpg");
  if (specs.some((s) => s.endState)) await extractFrame(opts.video, 0.1, beforePath, 1024);
  const framePaths: string[][] = [];
  for (const [i, s] of specs.entries()) {
    parts.push({ text: `\nCHECK ${i}: "${s.action}" (scripted at ${s.range}s).` });
    if (s.landmark)
      parts.push({ text: `LANDMARK for check ${i}: "${s.landmark.name}", cropped from the original photo:` }, await imagePart(s.landmark.crop));
    if (s.endState)
      parts.push({ text: `END-STATE check ${i}. BEFORE (first frame of this clip):` }, await imagePart(beforePath), {
        text: `AFTER frames (end of clip):`,
      });
    else parts.push({ text: `Frames:` });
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
      `For END-STATE checks also "end_state": [{"object","before","after","as_required"}] (else null).\n` +
      `"fine_detail": true ONLY if confirming the check depends on a hand working a small object (a pin, latch, button, valve, ` +
      `clip, small handle) while the person stays in place. Walking, exiting, carrying, pushing furniture, reaching a place, ` +
      `and other whole-body actions are ALWAYS false. If true, "focus_box_2d": a box around the hands and that object in the LAST frame ` +
      `([ymin, xmin, ymax, xmax], 0-1000), else null.\n` +
      `continuity.ok: is this the same location as REFERENCE, with any people keeping the same appearance?\n` +
      `artifacts.severe: melting bodies, extra limbs, objects morphing, or anything that would teach the wrong thing.\n` +
      `Return {"checks":[{"index","where","box_2d","change_across_frames","visible","confidence","reason","end_state","fine_detail","focus_box_2d"}],"continuity":{"ok","reason"},"artifacts":{"severe","reason"}}`,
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
      landmark: s.landmark ? { name: s.landmark.name, crop: relative(opts.runRoot, s.landmark.crop) } : undefined,
    }];
  });

  // ---- end states: BLIND before/after. The looker gets frames + object names only (never the expected result),
  // so it cannot just agree with the script; a text-only judge then compares its description with the requirement. ----
  await Promise.all(
    specs.map(async (s, i) => {
      if (s.canary || !s.endState) return;
      const r = v.checks.find((c) => c.index === i);
      const check = checks[i < canarySlot ? i : i - 1];
      if (!check) return;
      try {
        let objects = [...new Set((r?.end_state ?? []).map((o) => o.object))];
        if (!objects.length) {
          // the main verdict did not list them: derive them from the requirement text alone
          const named = await geminiJson(
            [
              {
                text:
                  `List the physical objects or people whose position or state this requirement is about: ` +
                  `"${s.action.replace(/^SCENE:\s*/, "")}". Return {"objects":["..."]}`,
              },
            ],
            z.object({ objects: z.array(z.string()).min(1) }),
            { temperature: 0 },
          );
          objects = named.objects;
        }
        const seen = await geminiJson(
          [
            {
              text:
                `Two frames from one video: BEFORE (start) and AFTER (end). For each object below, say exactly where it is ` +
                `and what state it is in, in each frame (which surface or shelf, open or closed, how far, which side). ` +
                `Be quantitative wherever something can be partly in/out or partly open/closed: say how much (e.g. "about half of ` +
                `the stool sticks out past the counter edge", "fully tucked under", "sash about a third open", "sash fully down"), ` +
                `measured against nearby fixed things (the counter edge, the hood frame), since the camera may have moved. ` +
                `Look for each object separately. Do not assume anything moved or stayed. If you cannot see it, say "not visible". ` +
                `Objects: ${objects.map((o) => `"${o}"`).join(", ")}. Return {"objects":[{"object","before","after"}]}`,
            },
            { text: "BEFORE:" },
            await imagePart(beforePath),
            { text: "AFTER:" },
            await imagePart(framePaths[i][framePaths[i].length - 1]),
          ],
          z.object({ objects: z.array(z.object({ object: z.string(), before: z.string(), after: z.string() })) }),
          { temperature: 0 },
        );
        const judged = await geminiJson(
          [
            {
              text:
                `Requirement for the end of a video clip: "${s.action.replace(/^SCENE:\s*/, "")}".\n` +
                `An observer who did not know the requirement described each object:\n` +
                seen.objects.map((o) => `- ${o.object}: BEFORE ${o.before}; AFTER ${o.after}`).join("\n") +
                `\nFor each object: after_ok = is its AFTER description consistent with the requirement? ` +
                `must_change = does the requirement describe the RESULT of an action on this object (moved somewhere, closed, ` +
                `opened, pushed in, put away) rather than a state that simply persists? before_already = does its BEFORE ` +
                `description already satisfy the requirement? Judge only from these descriptions. Allow small differences of degree ` +
                `("almost fully tucked in" satisfies "completely under"; "being set onto the shelf" satisfies "on the shelf"), ` +
                `but never a different place, a different object, or no change. ` +
                `Return {"objects":[{"object","after_ok","must_change","before_already"}]}`,
            },
          ],
          z.object({
            objects: z.array(
              z.object({ object: z.string(), after_ok: z.boolean(), must_change: z.boolean(), before_already: z.boolean() }),
            ),
          }),
          { temperature: 0 },
        );
        // A result that was already there at the start was not demonstrated: fail it (or the observer misread it).
        const table = seen.objects.map((o) => {
          const j = judged.objects.find((x) => x.object === o.object);
          const unchanged = !!j?.must_change && !!j?.before_already;
          return {
            ...o,
            after: unchanged ? `${o.after} (already like this at the start: the action is not shown)` : o.after,
            as_required: !!j?.after_ok && !unchanged,
          };
        });
        check.endState = table;
        const wrong = table.filter((o) => !o.as_required);
        if (check.visible && wrong.length) {
          check.visible = false;
          check.reason = `end state not reached: ${wrong.map((o) => `${o.object}: ${o.before} → ${o.after}`).join("; ")}`;
        }
      } catch (err) {
        if (check.visible) {
          check.visible = false;
          check.reason = `end-state comparison failed: ${String(err).slice(0, 160)}`;
        }
      }
    }),
  );

  // ---- zoomed second look: a fine hand/object detail is judged on enlarged crops, not room-scale frames ----
  await Promise.all(
    specs.map(async (s, i) => {
      if (s.canary) return;
      const r = v.checks.find((c) => c.index === i);
      const focus = toBox(r?.focus_box_2d ?? null);
      const check = checks[i < canarySlot ? i : i - 1];
      // end states already get the blind before/after comparison; zooming is for a hand detail during an action
      if (s.endState || !check?.visible || !r?.fine_detail || !focus) return;
      const zoomPaths = framePaths[i].map((p) => p.replace(/\.jpg$/, "_zoom.jpg"));
      try {
        await Promise.all(framePaths[i].map((p, j) => cropRegion(p, focus, zoomPaths[j], { pad: 0.3, minFrac: 0.25 })));
        const z2 = await geminiJson(
          [
            {
              text:
                `Zoomed crops (in time order) around the hands of a person in an AI-generated safety training video. ` +
                `The action claimed: "${s.action}". First describe what the object in question looks like in each crop and ` +
                `what changes. Then verdict: "yes" only if the crops clearly show the action happening as described ` +
                `(e.g. the pin is in the handle in one crop and out of it in a later one), "no" if they show it NOT happening, ` +
                `"cannot_tell" if the detail is too small, blurry or hidden to judge. Return {"object_state":"...","verdict":"yes"|"no"|"cannot_tell","reason":"..."}`,
            },
            ...(await Promise.all(zoomPaths.map((p) => imagePart(p)))),
          ],
          z.object({ object_state: z.string(), verdict: z.enum(["yes", "no", "cannot_tell"]), reason: z.string() }),
          { temperature: 0 },
        );
        check.zoom = { frames: zoomPaths.map((p) => relative(opts.runRoot, p)), verdict: z2.verdict, reason: `${z2.object_state} — ${z2.reason}` };
        if (z2.verdict === "no") {
          check.visible = false;
          check.reason = `zoomed check: not shown. ${z2.reason}`;
        } else if (z2.verdict === "cannot_tell") {
          check.visible = false;
          check.unverifiable = true;
          check.reason = `too fine to verify at this resolution; needs human review. ${z2.reason}`;
        }
      } catch (err) {
        check.visible = false;
        check.unverifiable = true;
        check.reason = `zoomed check failed: ${String(err).slice(0, 160)}`;
      }
    }),
  );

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
