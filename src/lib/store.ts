import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Caption } from "./caption";

export interface CheckResult {
  index: number;
  action: string; // human-readable
  range: string;
  visible: boolean;
  confidence: number;
  reason: string;
  frames: string[]; // run-relative paths
  evidence?: string; // where the actor is + what changes across frames
  box?: number[]; // normalized [x0,y0,x1,y1] of the actor in the last sampled frame
  actorHeight?: number;
  modelSaidVisible?: boolean; // raw model verdict before the geometric gate
  landmark?: { name: string; crop: string }; // the photo landmark this check must happen at
  zoom?: { frames: string[]; verdict: "yes" | "no" | "cannot_tell"; reason: string }; // second look at the hands
  unverifiable?: boolean; // too fine to judge at this resolution: needs a human
  endState?: { object: string; before: string; after: string; as_required: boolean }[]; // before -> after per object
  technique?: {
    measurable: boolean;
    pass: boolean;
    samples: number;
    window: [number, number];
    rules: { primitive: string; label: string; metric: string; measured: number | null; op: "<" | ">"; value: number; pass: boolean }[];
    series: Record<string, [number, number][]>;
  };
}

export interface Candidate {
  id: string;
  seed: number;
  attempt: number;
  status: "queued" | "rendering" | "verifying" | "done" | "failed" | "unverified"; // unverified: rendered, checker unavailable
  video?: string;
  lastFrame?: string;
  checks?: CheckResult[];
  continuity?: { ok: boolean; reason: string };
  artifacts?: { severe: boolean; reason: string };
  canary?: { action: string; tripped: boolean; reason: string };
  score?: number;
  passed?: boolean;
  error?: string;
  renderMs?: number;
}

export interface StepState {
  index: number;
  title: string;
  instruction: string;
  seconds: number;
  caption: Caption;
  sceneChecks: SceneCheck[];
  history: { attempt: number; reason: string; caption: Caption }[];
  status: "pending" | "running" | "verified" | "flagged" | "failed";
  feedback?: string[]; // reviewer notes: fed to the script rewrite and checked on the new clip
  attempts: number;
  candidates: Candidate[];
  chosen?: string;
  startFrame?: string;
}

export interface SceneCheck {
  text: string;
  when: "throughout" | "end";
  landmark?: string | null; // id of a landmark in the original photo
}
export interface Landmark {
  id: string;
  name: string;
  box: number[]; // normalized [x0,y0,x1,y1] in the original photo
  crop: string; // run-relative path
}
export interface RunState {
  id: string;
  createdAt: number;
  mode: "live" | "mock";
  status: "compiling" | "rendering" | "stitching" | "done" | "error" | "stopped";
  parent?: { id: string; fromStep: number }; // forked from another run, re-rendering from this (1-based) step
  title?: string;
  procedure: string;
  photo: string;
  seeds: number;
  steps: StepState[];
  compile?: { attempts: number; errorsFixed: string[] };
  landmarks?: Landmark[];
  logs: { t: number; msg: string }[];
  final?: string;
  captioned?: string; // final video with burned-in step captions
  cues?: { start: number; end: number; step: number; stepTitle: string; status: string; text: string }[];
  report?: {
    stepsVerified: number;
    stepsTotal: number;
    checksPassed: number;
    checksTotal: number;
    renders: number;
    repairs: number;
    seconds: number;
  };
  error?: string;
}

export const RUNS_DIR = join(process.cwd(), "runs");

const g = globalThis as unknown as { __runs?: Map<string, RunState> };
export const runs: Map<string, RunState> = (g.__runs ??= new Map());

export const runDir = (id: string) => join(RUNS_DIR, id);

/** Stop switches for runs in progress (in-process, like `runs`). */
const gs = globalThis as unknown as { __stops?: Map<string, AbortController> };
export const stops: Map<string, AbortController> = (gs.__stops ??= new Map());
export const isFinished = (s: RunState["status"]) => s === "done" || s === "error" || s === "stopped";

export function save(run: RunState) {
  mkdirSync(runDir(run.id), { recursive: true });
  writeFileSync(join(runDir(run.id), "state.json"), JSON.stringify(run, null, 2));
}

export function log(run: RunState, msg: string) {
  run.logs.push({ t: Date.now(), msg });
  console.log(`[run ${run.id}] ${msg}`);
  save(run);
}

/** Load a run from memory or disk. A run on disk that never finished was cut off by a server restart. */
export function loadRun(id: string): RunState | null {
  const live = runs.get(id);
  if (live) return live;
  try {
    const r: RunState = JSON.parse(readFileSync(join(runDir(id), "state.json"), "utf8"));
    if (!isFinished(r.status)) {
      r.status = "error";
      r.error = "interrupted: the server restarted while this run was in progress";
    }
    return r;
  } catch {
    return null;
  }
}
