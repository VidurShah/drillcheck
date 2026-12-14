import { copyFile, mkdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { type Caption, serializeCaption, validateCaption } from "./caption";
import { compileProcedure, regroundInit, repairStep, stepCaption, widenOpening } from "./compile";
import { captionRun } from "./captions";
import { cropRegion, stitch } from "./ffmpeg";
import { render } from "./reactor";
import { type Candidate, log, type RunState, runDir, save, type StepState, stops } from "./store";
import { toBox, verifyClip } from "./verify";
import { GeminiQuotaError } from "./gemini";

const MAX_ATTEMPTS = 2; // original script + one repaired script

class Stopped extends Error {}

export async function runPipeline(run: RunState) {
  const root = runDir(run.id);
  const rel = (p: string) => relative(root, p);
  const ctl = new AbortController();
  stops.set(run.id, ctl);
  const halt = () => {
    if (ctl.signal.aborted) throw new Stopped();
  };
  const photo = join(root, run.photo);
  try {
   if (!run.steps.length) {
    // 1. COMPILE
    log(run, "compiling procedure into world-model scripts");
    const { plan, attempts, errorsFixed } = await compileProcedure(run.procedure, photo, (m) => log(run, m));
    run.title = plan.title;
    run.compile = { attempts, errorsFixed };
    // Landmarks: crop each referenced object out of the ORIGINAL photo, so checks can insist on the real one.
    run.landmarks = [];
    await mkdir(join(root, "landmarks"), { recursive: true });
    for (const l of plan.landmarks ?? []) {
      const box = toBox(l.box_2d);
      if (!box) continue;
      const crop = join(root, "landmarks", `${l.id.replace(/[^\w-]/g, "")}.jpg`);
      try {
        await cropRegion(photo, box, crop, { pad: 0.25, minFrac: 0.15, width: 512 });
        run.landmarks.push({ id: l.id, name: l.name, box, crop: rel(crop) });
      } catch (err) {
        log(run, `landmark ${l.id} crop failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (run.landmarks.length) log(run, `landmarks in the photo: ${run.landmarks.map((l) => `${l.id} ${l.name}`).join("; ")}`);
    run.steps = plan.steps.map((s, i) => ({
      index: i,
      title: s.title,
      instruction: s.instruction,
      seconds: s.seconds,
      caption: stepCaption(plan, s, plan.init_frame_visual_description),
      sceneChecks: s.scene_checks ?? [],
      history: [],
      status: "pending",
      attempts: 0,
      candidates: [],
    }));
    log(run, `compiled ${run.steps.length} steps (${attempts} pass${attempts > 1 ? "es" : ""}, ${errorsFixed.length} rule violations fixed)`);
   }

    // 2. RENDER -> VERIFY -> REPAIR, step by step (each step starts from the previous chosen clip)
    run.status = "rendering";
    let startFrame = photo;
    for (const step of run.steps) {
      const kept = step.chosen && step.candidates.find((c) => c.id === step.chosen);
      if (kept && step.status !== "pending") {
        // kept from the run this one was forked from: just continue from its last frame
        startFrame = join(root, kept.lastFrame!);
        continue;
      }
      halt();
      step.status = "running";
      step.startFrame = rel(startFrame);
      if (step.index > 0) {
        const g = await regroundInit(startFrame);
        step.caption = { ...step.caption, init_frame_visual_description: g.description };
        log(run, `step ${step.index + 1}: re-grounded script on the actual previous frame`);
        if (g.actorHeight !== null && g.actorHeight > 0.75) {
          step.caption = widenOpening(step.caption);
          log(run, `step ${step.index + 1}: previous step ended in a close-up (${Math.round(g.actorHeight * 100)}% of frame); opening with a pull-back`);
        }
      }
      halt();
      const winner = await runStep(run, step, startFrame, ctl.signal);
      startFrame = join(root, winner.lastFrame!);
    }

    // 3. STITCH + REPORT
    halt();
    run.status = "stitching";
    save(run);
    const chosen = run.steps.map((s) => join(root, s.candidates.find((c) => c.id === s.chosen)!.video!));
    await stitch(chosen, join(root, "concat.txt"), join(root, "final.mp4"));
    run.final = "final.mp4";
    try {
      run.cues = await captionRun(run, root);
      run.captioned = "final_captioned.mp4";
    } catch (err) {
      log(run, `captions failed (video still available): ${err instanceof Error ? err.message : err}`);
    }

    const allChecks = run.steps.flatMap((s) => s.candidates.find((c) => c.id === s.chosen)?.checks ?? []);
    run.report = {
      stepsVerified: run.steps.filter((s) => s.status === "verified").length,
      stepsTotal: run.steps.length,
      checksPassed: allChecks.filter((c) => c.visible && c.confidence >= 0.6).length,
      checksTotal: allChecks.length,
      // renders made by THIS run (a fork inherits the earlier steps' clips)
      renders: run.steps.slice((run.parent?.fromStep ?? 1) - 1).reduce((n, s) => n + s.candidates.length, 0),
      repairs: run.steps.reduce((n, s) => n + s.history.length, 0),
      seconds: Math.round((Date.now() - run.createdAt) / 1000),
    };
    run.status = "done";
    log(run, `done: ${run.report.stepsVerified}/${run.report.stepsTotal} steps verified`);
  } catch (err) {
    if (err instanceof GeminiQuotaError) {
      for (const s of run.steps) if (s.status === "running") s.status = "pending";
      run.status = "stopped";
      log(
        run,
        `paused: the Gemini checker is out of quota (${err.message}). No more clips will be rendered until it can check them. ` +
          `Finished steps are kept: start a new run from the paused step once the quota resets.`,
      );
    } else if (err instanceof Stopped || ctl.signal.aborted) {
      for (const s of run.steps) if (s.status === "running") s.status = "pending";
      run.status = "stopped";
      log(run, "stopped by user. Finished steps are kept; start a new run from any step to continue. Clips already submitted to Reactor still finish on their side.");
    } else {
      run.status = "error";
      run.error = err instanceof Error ? err.message : String(err);
      log(run, `error: ${run.error}`);
    }
  } finally {
    stops.delete(run.id);
  }
}

async function runStep(run: RunState, step: StepState, startFrame: string, signal: AbortSignal): Promise<Candidate> {
  const root = runDir(run.id);
  const halt = () => {
    if (signal.aborted) throw new Stopped();
  };
  // Reviewer feedback: rewrite the script around it before the first render.
  if (step.feedback?.length) {
    log(run, `step ${step.index + 1}: revising script from reviewer feedback`);
    const notes = step.feedback.map((f) => `HUMAN REVIEWER, about the previous take of this step: ${f}`);
    const revised = await repairStep(step.caption, step.seconds, step.instruction, notes);
    halt();
    if (revised.caption) {
      step.history.push({ attempt: 0, reason: `reviewer feedback: ${step.feedback.join(" | ")}`, caption: step.caption });
      step.caption = revised.caption;
    } else log(run, `step ${step.index + 1}: could not revise from feedback (${revised.errors.slice(0, 2).join("; ")}); using the previous script`);
  }
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    halt();
    step.attempts = attempt;
    let errs = validateCaption(step.caption, step.seconds);
    if (errs.length) {
      // e.g. a script inherited from an older run that newer rules reject: repair it rather than abort
      log(run, `step ${step.index + 1}: script breaks the rules (${errs.slice(0, 2).join("; ")}); repairing`);
      const fixed = await repairStep(step.caption, step.seconds, step.instruction, errs.map((e) => `script rule: ${e}`));
      if (fixed.caption) step.caption = fixed.caption;
      errs = validateCaption(step.caption, step.seconds);
      if (errs.length) throw new Error(`step ${step.index + 1} script invalid: ${errs.join("; ")}`);
    }
    const caption = step.caption;
    log(run, `step ${step.index + 1}: rendering ${run.seeds} seeds (attempt ${attempt})`);

    const batch = Array.from({ length: run.seeds }, (_, k) => {
      const c: Candidate = { id: `s${step.index}a${attempt}k${k}`, seed: 1000 + attempt * 97 + k * 13, attempt, status: "queued" };
      step.candidates.push(c);
      return c;
    });
    save(run);
    await Promise.all(batch.map((c) => renderAndVerify(run, step, c, caption, startFrame, root, signal)));
    halt();
    const quota = batch.find((c) => c.status === "unverified");
    if (quota) throw new GeminiQuotaError(quota.error ?? "quota exceeded");

    const done = batch.filter((c) => c.status === "done");
    const best = [...done].sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0];
    const passed = done.filter((c) => c.passed).sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0];
    if (passed) {
      step.chosen = passed.id;
      step.status = "verified";
      log(run, `step ${step.index + 1}: VERIFIED (seed ${passed.seed}, score ${passed.score?.toFixed(2)})`);
      return passed;
    }

    const failures = [
      ...new Set(done.flatMap((c) => (c.checks ?? []).filter((k) => !k.visible || k.confidence < 0.6).map((k) => `${k.action}: ${k.reason}`))),
    ].slice(0, 8);

    if (attempt < MAX_ATTEMPTS && failures.length) {
      log(run, `step ${step.index + 1}: no seed passed; repairing script from ${failures.length} failure(s)`);
      const repaired = await repairStep(caption, step.seconds, step.instruction, failures);
      if (repaired.caption) {
        step.history.push({ attempt, reason: failures.join(" | "), caption });
        step.caption = repaired.caption;
        continue;
      }
      log(run, `step ${step.index + 1}: repair produced no valid script (${repaired.errors.slice(0, 3).join("; ")})`);
    }
    if (!best) {
      step.status = "failed";
      throw new Error(`step ${step.index + 1}: every render failed`);
    }
    step.chosen = best.id;
    step.status = "flagged";
    log(run, `step ${step.index + 1}: FLAGGED — best unverified take used (score ${best.score?.toFixed(2)}); needs human review`);
    return best;
  }
  throw new Error("unreachable");
}

async function renderAndVerify(
  run: RunState,
  step: StepState,
  c: Candidate,
  caption: Caption,
  startFrame: string,
  root: string,
  signal: AbortSignal,
) {
  const outDir = join(root, `step${step.index + 1}`, c.id);
  await mkdir(outDir, { recursive: true });
  try {
    c.status = "rendering";
    save(run);
    await copyFile(startFrame, join(outDir, "start.png"));
    const r = await render({ caption: serializeCaption(caption), seconds: step.seconds, seed: c.seed, startingFrame: startFrame, outDir, signal });
    if (signal.aborted) throw new Error("stopped by user");
    c.video = relative(root, r.video);
    c.lastFrame = relative(root, r.lastFrame);
    c.renderMs = r.ms;
    c.status = "verifying";
    save(run);
    const v = await verifyClip({
      video: r.video,
      caption,
      seconds: step.seconds,
      reference: startFrame,
      outDir,
      runRoot: root,
      sceneChecks: step.sceneChecks,
      landmarks: (run.landmarks ?? []).map((l) => ({ ...l, crop: join(root, l.crop) })),
      reviewerNotes: step.feedback,
    });
    Object.assign(c, v, { status: "done" });
  } catch (err) {
    if (err instanceof GeminiQuotaError && c.video) {
      // the clip is fine; only the checker is unavailable: keep it, unverified
      c.status = "unverified";
      c.error = err.message;
      save(run);
      return;
    }
    c.status = "failed";
    c.error = err instanceof Error ? err.message : String(err);
    log(run, `step ${step.index + 1} seed ${c.seed}: ${c.error}`);
  }
  save(run);
}
