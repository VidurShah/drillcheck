import { z } from "zod";
import { CAMERA_TAGS, type Caption, type CaptionEvent, normalizeCaption, validateCaption } from "./caption";
import { geminiJson, imagePart } from "./gemini";
import { PRIMITIVE_CATALOG } from "./technique";

// ---------- schemas for Gemini output ----------
const zEvent = z.object({
  event_index: z.number().int(),
  time_range_sec: z.string(),
  event_description: z.string(),
  camera_motion: z.array(z.object({ time_range_sec: z.string(), camera_motion: z.array(z.string()) })),
  contained_actions: z.array(
    z.object({ time_range_sec: z.string(), action: z.string(), technique: z.array(z.string()).optional() }),
  ),
});
const zSubject = z.object({ subject_id: z.string(), display_name: z.string(), subject_attribute: z.string() });
const zPlan = z.object({
  title: z.string(),
  video_style: z.string(),
  lighting: z.string(),
  perspective_view: z.string(),
  init_frame_visual_description: z.string(),
  subjects: z.array(zSubject).min(1),
  steps: z
    .array(
      z.object({
        title: z.string(),
        instruction: z.string(),
        seconds: z.number().int().min(5).max(10),
        events: z.array(zEvent).min(1),
      }),
    )
    .min(1)
    .max(8),
});
export type Plan = z.infer<typeof zPlan>;

const FORMAT_RULES = `
FastPAN2 caption rules (a video world model renders each step from a structured script):
- Each step becomes one continuous clip of "seconds" (whole number, 5-8 recommended).
- events: timed phases covering 0 to seconds with NO gaps or overlaps. time_range_sec is a string like "0 to 2.5".
- event_description: plain description of what happens. NEVER include subject ids here.
- camera_motion: list of {time_range_sec, camera_motion:[tags]} covering the event's whole range.
  Allowed tags: ${CAMERA_TAGS.join(", ")}. "static" never combines with another tag.
- contained_actions: {time_range_sec (inside its event), action}. Each action MUST start with the actor's subject id, e.g. "<|Subject1|> grips the extinguisher handle with both hands".
- Subject ids look like <|Subject1|> and appear ONLY in subjects and in actions.
- subject_attribute is the stable appearance (clothing, hair, build) and is reused verbatim in every step so the person stays identical.
`;

const DESIGN_RULES = `
Design rules for VERIFIABLE training video:
- 3 to 6 steps. One step = one clearly visible physical action, done at whole-body / room scale.
- Avoid fine finger work, tiny parts, text, or anything a camera at room distance could not see.
- Every contained action must be something a strict reviewer could confirm from 2-3 still frames. Give each action at least 1.5 seconds.
- At most 3 actions per step. Prefer one subject (a worker) unless the procedure needs more.
- If no person is in the photo, step 1 must begin with <|Subject1|> walking into frame.
- FRAMING IS CRITICAL: during every action the acting person must fill at least 1/3 of the frame height
  (but see MEASURED TECHNIQUE below: those actions need the whole body visible). If the photo is a wide or
  distant view, begin step 1 with dolly_forward / zoom_in toward where the action happens, and keep the camera close afterwards.
- Use camera motion purposefully (zoom_in or dolly_forward toward the key object during the key action), otherwise static.
- Keep descriptions concise: the whole caption for one step must stay under ~1300 tokens.
- init_frame_visual_description describes ONLY the photo as a still image: no actions, no future, no camera movement, no subject ids.

MEASURED TECHNIQUE: each contained action may carry "technique": a list of primitive names. These are checked by
pose estimation (joint angles) over the action's time range, so they catch an action done the WRONG way.
Attach a primitive ONLY when the PROCEDURE TEXT ITSELF instructs that body mechanic (e.g. it says "bend your knees",
"keep your back straight", "lift with your legs", "don't twist"). Never infer body-mechanics lessons the procedure does not state,
and never attach them to staging (entering the frame, walking to a position, standing). Most procedures need none.
An action that carries technique must keep the WHOLE BODY in frame, head to feet, for its entire duration
(the person about 50-80% of frame height); pose estimation cannot measure legs that are cropped out.
An action with technique must span the WHOLE motion (e.g. a lift_with_legs action runs from fully crouched to fully standing)
and last at least 2 seconds. Only use these names:
${PRIMITIVE_CATALOG}
`;

export function stepCaption(plan: Plan, step: Plan["steps"][number], init: string): Caption {
  return normalizeCaption({
    video_style: plan.video_style,
    lighting: plan.lighting,
    perspective_view: plan.perspective_view,
    subjects_lifecycle: plan.subjects,
    init_frame_visual_description: init,
    events: step.events as CaptionEvent[],
    quality: { video_quality: "high quality, sharp, realistic", text_logos_overlays: null, artifacts: null },
  });
}

/**
 * Procedure text + photo -> plan -> per-step captions, validated against the
 * caption rules. Validation errors are fed back to Gemini until they pass.
 */
export async function compileProcedure(procedure: string, photoPath: string, onLog: (m: string) => void) {
  const photo = await imagePart(photoPath);
  let plan = await geminiJson(
    [
      {
        text:
          `You are a compiler from written safety/operating procedures to scripts for a video world model.\n` +
          `The image is the REAL location where the procedure will be shown (this is the first frame of the video).\n` +
          FORMAT_RULES +
          DESIGN_RULES +
          `\nReturn JSON: {"title","video_style","lighting","perspective_view","init_frame_visual_description","subjects":[{"subject_id","display_name","subject_attribute"}],"steps":[{"title","instruction","seconds","events":[...]}]}\n` +
          `video_style must state that each clip is one continuous shot, realistic.\n\nPROCEDURE:\n${procedure}`,
      },
      photo,
    ],
    zPlan,
    { temperature: 0.5 },
  );

  const errorsFixed: string[] = [];
  let attempts = 1;
  for (; attempts <= 4; attempts++) {
    const problems = plan.steps.flatMap((s, i) =>
      validateCaption(stepCaption(plan, s, plan.init_frame_visual_description), s.seconds).map(
        (e) => `step ${i + 1} ("${s.title}"): ${e}`,
      ),
    );
    if (!problems.length) break;
    onLog(`compile: ${problems.length} rule violation(s), repairing (pass ${attempts})`);
    errorsFixed.push(...problems);
    if (attempts === 4) throw new Error(`could not produce a valid script:\n${problems.join("\n")}`);
    plan = await geminiJson(
      [
        {
          text:
            FORMAT_RULES +
            `\nThis plan violates the rules. Fix ONLY what is needed and return the full corrected plan JSON (same shape, keep "technique" fields).\n` +
            `VIOLATIONS:\n${problems.join("\n")}\n\nPLAN:\n${JSON.stringify(plan)}`,
        },
      ],
      zPlan,
      { temperature: 0.2 },
    );
  }
  return { plan, attempts, errorsFixed };
}

/** For step k>1: describe the ACTUAL frame we will start from, so the script matches reality. */
export async function regroundInit(framePath: string): Promise<string> {
  const r = await geminiJson(
    [
      {
        text:
          `Describe this image as a single still frame for a video model's init_frame_visual_description: ` +
          `people (appearance, pose, what they hold), objects, layout, setting. No future actions, no camera movement, ` +
          `no subject ids. 2-4 sentences. Return {"description": "..."}`,
      },
      await imagePart(framePath),
    ],
    z.object({ description: z.string() }),
    { temperature: 0.2 },
  );
  return r.description;
}

/** All seeds failed verification: rewrite the step so it is easier to render and to see. */
export async function repairStep(caption: Caption, seconds: number, instruction: string, failures: string[]) {
  const zFix = z.object({ events: z.array(zEvent).min(1) });
  let lastErrors: string[] = [];
  for (let i = 0; i < 3; i++) {
    const fix = await geminiJson(
      [
        {
          text:
            FORMAT_RULES +
            DESIGN_RULES +
            `\nA video world model rendered this step several times and a reviewer could NOT see these actions:\n` +
            failures.map((f) => `- ${f}`).join("\n") +
            `\n\nRewrite ONLY the events for this ${seconds}s step so the required action is unmistakable on camera: ` +
            `simplify it, make the motion larger and slower, give it more time, and move the camera closer (zoom_in / dolly_forward) during it. ` +
            `If a measured technique failed, the motion itself must change: script it explicitly as a full, slow, exaggerated movement ` +
            `(e.g. "starts fully crouched with knees deeply bent, then slowly straightens the legs to stand"). ` +
            `Keep the same subjects, the same procedural meaning, and the same "technique" lists on the equivalent actions. ` +
            `NEVER add actions the STEP INSTRUCTION does not describe just to make a check pass.\nSTEP INSTRUCTION: ${instruction}\n` +
            `CURRENT CAPTION:\n${JSON.stringify(caption)}\n` +
            (lastErrors.length
              ? `\nYOUR PREVIOUS REWRITE BROKE THESE RULES, fix them:\n${lastErrors.map((e) => `- ${e}`).join("\n")}\n`
              : "") +
            `\nReturn {"events":[...]}`,
        },
      ],
      zFix,
      { temperature: 0.6 },
    );
    const next = normalizeCaption({ ...caption, events: fix.events as CaptionEvent[] });
    lastErrors = validateCaption(next, seconds);
    // Repair may change HOW an action is staged, never WHAT is taught: technique lists must survive unchanged.
    const sig = (c: Caption) =>
      c.events
        .flatMap((e) => e.contained_actions.map((a) => [...(a.technique ?? [])].sort().join("+")))
        .filter(Boolean)
        .sort()
        .join("|");
    if (sig(next) !== sig(caption))
      lastErrors.push(
        `technique lists changed (was "${sig(caption) || "none"}", now "${sig(next) || "none"}"); keep exactly the same technique lists on the equivalent actions and do not add steps the procedure does not contain`,
      );
    if (!lastErrors.length) return { caption: next, errors: [] };
  }
  return { caption: null, errors: lastErrors };
}
