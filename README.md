# DrillCheck

Written procedure + a photo of your real space → a training video of that procedure in **that** space,
rendered by FastPAN2 and **verified step by step against its own script**.

## Pipeline

1. **Compile.** Gemini turns the procedure into FastPAN2's structured caption (subjects, timed actions,
   camera tags) per step. `src/lib/caption.ts` checks every rule (no gaps, ranges sum to clip length,
   subject ids only in actions, valid camera tags, token budget). Violations go back to Gemini until clean.
2. **Render N seeds.** Each step is rendered with `prompt_mode: "raw"` at several seeds in parallel,
   under Reactor's rate limit (burst 3, 10/min).
3. **Verify.** Each scripted action has a time range, so frames are pulled at exactly those timestamps
   and a strict vision check asks "is this action visibly performed?", plus continuity and artifact checks.
   **Measured technique:** actions that teach body mechanics carry named primitives (`squat_down`,
   `lift_with_legs`, `back_straight`, `load_close`, `no_twist`, ...). MediaPipe Pose measures joint angles over the
   action's window and fixed, calibrated thresholds decide pass/fail (`src/lib/technique.ts`, `pose/pose.py`).
   Gemini only picks which primitives apply; it never sets numbers. An action passes only if it is seen AND measured.
   Canary checks (a fake action hidden among the real ones) and a minimum actor size guard against a lenient verifier.
4. **Self-repair.** If no seed passes, the failure reasons drive a rewrite of that step's script
   (bigger and slower motion, closer camera) and it re-renders. If it still fails, the step is **flagged** for human review.
5. **Chain + re-ground.** The chosen take's `last_frame.png` starts the next step, and that step's
   `init_frame_visual_description` is re-written from the *actual* frame.
6. **Stitch + report.** Chosen takes are joined into `final.mp4`, with steps verified, checks passed,
   renders and repairs reported.

## Run

```bash
pnpm install
pose/setup.sh                       # Python 3.12 venv + MediaPipe + pose model (needs uv)
cp .env.local.example .env.local   # fill in keys
pnpm dev
```

Without `REACTOR_API_KEY` the app runs in **mock mode**: compile and verify are real, but clips are a
push-in on the start frame, so verification (correctly) fails and the repair/flag path runs.

Runs are stored in `./runs/<id>/` (`state.json`, every take, every sampled frame).
This runs long background jobs in the Node server, so run it locally (`pnpm dev` / `pnpm start`), not on serverless.
