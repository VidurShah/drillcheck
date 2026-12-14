// Measured technique checks. Gemini only chooses WHICH named primitives apply to an action;
// the thresholds are fixed here and were calibrated on real FastPAN2 clips with MediaPipe Pose.
// Rule for adding primitives: measure body mechanics only, never something that depends on the scene
// (where the box sits, which way the camera faces). Those belong to the visual check.

import { spawn } from "node:child_process";
import { join } from "node:path";

export type Metric =
  | "knee_angle"
  | "hip_angle"
  | "trunk_lean"
  | "hip_height"
  | "wrist_height"
  | "hands_out"
  | "twist"
  | "box_height";

export const METRIC_LABEL: Record<Metric, string> = {
  knee_angle: "knee angle (°)",
  hip_angle: "hip angle (°)",
  trunk_lean: "back lean from vertical (°)",
  hip_height: "hip height (× body)",
  wrist_height: "hand height (× body)",
  hands_out: "hands-to-body distance (× torso)",
  twist: "shoulder-hip twist (°)",
  box_height: "person height (× frame)",
};

type Agg = "min" | "max" | "median" | "start" | "end" | "rise";
interface Rule {
  metric: Metric;
  agg: Agg;
  op: "<" | ">";
  value: number;
  label: string;
}
interface Primitive {
  description: string;
  rules: Rule[];
}

export const PRIMITIVES: Record<string, Primitive> = {
  squat_down: {
    description: "bends knees and hips to lower the body (squat / crouch)",
    rules: [
      { metric: "knee_angle", agg: "min", op: "<", value: 120, label: "knees bend below 120°" },
      { metric: "hip_height", agg: "min", op: "<", value: 0.42, label: "hips drop low" },
    ],
  },
  back_straight: {
    description: "keeps the back near vertical while bending or lifting",
    rules: [{ metric: "trunk_lean", agg: "max", op: "<", value: 30, label: "back lean stays under 30°" }],
  },
  lift_with_legs: {
    description: "rises from a squat by straightening the legs (the legs do the lifting)",
    rules: [
      { metric: "knee_angle", agg: "start", op: "<", value: 135, label: "starts with knees bent (<135°)" },
      { metric: "knee_angle", agg: "end", op: ">", value: 155, label: "ends with legs straight (>155°)" },
      { metric: "trunk_lean", agg: "max", op: "<", value: 35, label: "back lean stays under 35°" },
    ],
  },
  stand_upright: {
    description: "stands tall with straight legs and upright back",
    rules: [
      { metric: "knee_angle", agg: "median", op: ">", value: 155, label: "legs straight (>155°)" },
      { metric: "trunk_lean", agg: "median", op: "<", value: 15, label: "back upright (<15°)" },
    ],
  },
  load_close: {
    description: "holds the load close to the body",
    rules: [{ metric: "hands_out", agg: "median", op: "<", value: 0.45, label: "hands within 0.45 torso of the hips" }],
  },
  arms_raised: {
    description: "raises the arms above the head",
    rules: [{ metric: "wrist_height", agg: "max", op: ">", value: 0.95, label: "hands above head (>0.95 body)" }],
  },
  no_twist: {
    description: "turns by moving the feet, without twisting the torso",
    rules: [{ metric: "twist", agg: "max", op: "<", value: 45, label: "shoulder-hip twist under 45°" }],
  },
};

/** Primitives that contradict each other inside one action window (bent legs vs straight legs). */
export const CONFLICTS: [string, string][] = [
  ["stand_upright", "lift_with_legs"],
  ["stand_upright", "squat_down"],
  ["squat_down", "lift_with_legs"],
];

/**
 * Phrases that must appear in the procedure for a primitive to be attached. The compiler is told to attach rules
 * only when the procedure states the body mechanic; this enforces it in code (models do not always obey).
 */
const CUES: Record<string, RegExp> = {
  squat_down: /\b(squat|crouch|bend (your |the )?knees|knees bent|bending (your |the )?knees)/i,
  back_straight: /\b(back straight|straight back|keep (your |the )?back|neutral spine|don.?t (bend|round) (your |the )?back)/i,
  lift_with_legs: /\b(lift(ing)? with (your |the )?legs|use (your |the )?legs|legs do the (lifting|work))/i,
  stand_upright: /\b(stand (up )?(straight|upright|tall)|straighten up|stand up)/i,
  load_close: /\b(close to (your |the )?body|keep (the |it |load )*close|hug the load|close to your (chest|waist))/i,
  arms_raised: /\b(raise (your |both )?arms|arms (up|overhead)|above (your )?head|reach up|overhead)/i,
  no_twist: /\b(twist|pivot|turn (with |using )?(your )?feet)/i,
};
export function statedInProcedure(primitive: string, procedure: string): boolean {
  return CUES[primitive]?.test(procedure) ?? false;
}

export const PRIMITIVE_CATALOG = Object.entries(PRIMITIVES)
  .map(([k, p]) => `${k}: ${p.description}`)
  .join("\n");

// ---------------- pose extraction ----------------
export interface PoseFrame {
  t: number;
  ok: boolean;
  vis?: number;
  box?: number[];
  m?: Partial<Record<Metric, number | null>>;
}
const POSE_DIR = join(process.cwd(), "pose");
const MIN_VIS = 0.7;

export function extractPose(video: string, box?: number[]): Promise<PoseFrame[]> {
  return new Promise((resolve, reject) => {
    const args = [join(POSE_DIR, "pose.py"), video, "--fps", "8", ...(box ? ["--box", box.join(",")] : [])];
    const p = spawn(join(POSE_DIR, ".venv/bin/python"), args);
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => {
      if (code !== 0) return reject(new Error(`pose.py exited ${code}: ${err.slice(-400)}`));
      try {
        const frames: PoseFrame[] = JSON.parse(out).frames;
        for (const f of frames) if (f.m && f.box) f.m.box_height = f.box[3] - f.box[1];
        resolve(frames);
      } catch (e) {
        reject(e);
      }
    });
  });
}

// ---------------- rule evaluation ----------------
export interface RuleResult {
  primitive: string;
  label: string;
  metric: Metric;
  measured: number | null;
  op: "<" | ">";
  value: number;
  pass: boolean;
}
export interface TechniqueResult {
  measurable: boolean;
  pass: boolean;
  rules: RuleResult[];
  samples: number;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

function aggregate(vals: number[], agg: Agg): number {
  const k = Math.max(1, Math.round(vals.length * 0.3));
  switch (agg) {
    case "min": // 2nd smallest, robust to a single bad frame
      return [...vals].sort((a, b) => a - b)[Math.min(1, vals.length - 1)];
    case "max":
      return [...vals].sort((a, b) => b - a)[Math.min(1, vals.length - 1)];
    case "median":
      return median(vals);
    case "start":
      return median(vals.slice(0, k));
    case "end":
      return median(vals.slice(-k));
    case "rise":
      return median(vals.slice(-k)) - median(vals.slice(0, k));
  }
}

const MIN_SAMPLES = 4;

/** Evaluate the primitives over the action's time window [a, b] (padded slightly: generation timing is loose). */
export function evaluate(frames: PoseFrame[], window: [number, number], primitives: string[]): TechniqueResult {
  const [a, b] = [window[0] - 0.4, window[1] + 0.4];
  const inWin = frames.filter((f) => f.ok && (f.vis ?? 0) >= MIN_VIS && f.t >= a && f.t <= b);
  const rules: RuleResult[] = [];
  let measurable = true;
  for (const name of primitives) {
    const prim = PRIMITIVES[name];
    if (!prim) continue;
    for (const r of prim.rules) {
      const vals = inWin.map((f) => f.m?.[r.metric]).filter((v): v is number => typeof v === "number");
      if (vals.length < MIN_SAMPLES) {
        measurable = false;
        rules.push({ primitive: name, label: r.label, metric: r.metric, measured: null, op: r.op, value: r.value, pass: false });
        continue;
      }
      const m = aggregate(vals, r.agg);
      rules.push({
        primitive: name,
        label: r.label,
        metric: r.metric,
        measured: Math.round(m * 100) / 100,
        op: r.op,
        value: r.value,
        pass: r.op === "<" ? m < r.value : m > r.value,
      });
    }
  }
  return { measurable, pass: measurable && rules.every((r) => r.pass), rules, samples: inWin.length };
}

/** Compact series for the UI chart: only the metrics a check actually used. */
export function series(frames: PoseFrame[], metrics: Metric[]) {
  const out: Partial<Record<Metric, [number, number][]>> = {};
  for (const m of new Set(metrics)) {
    out[m] = frames
      .filter((f) => f.ok && (f.vis ?? 0) >= MIN_VIS && typeof f.m?.[m] === "number")
      .map((f) => [f.t, Math.round((f.m![m] as number) * 100) / 100]);
  }
  return out;
}
