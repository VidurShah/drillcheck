// FastPAN2 structured caption: types, validation, serialization.
import { CONFLICTS, PRIMITIVES } from "./technique";
// Format per Reactor's FastPAN2 schema / prompt guide (raw prompt_mode).

export const CAMERA_TAGS = [
  "static",
  "pan_left",
  "pan_right",
  "tilt_up",
  "tilt_down",
  "track_left",
  "track_right",
  "dolly_forward",
  "dolly_backward",
  "dolly_up",
  "dolly_down",
  "zoom_in",
  "zoom_out",
  "roll_clockwise",
  "roll_counterclockwise",
  "unstable",
] as const;

export interface Subject {
  subject_id: string; // "<|Subject1|>"
  display_name: string;
  subject_attribute: string;
}

export interface TimedCamera {
  time_range_sec: string;
  camera_motion: string[];
}

export interface TimedAction {
  time_range_sec: string;
  action: string; // must start with a subject id
  technique?: string[]; // DrillCheck-only: measured pose primitives; stripped before sending to FastPAN2
}

export interface CaptionEvent {
  event_index: number;
  time_range_sec: string;
  event_description: string;
  camera_motion: TimedCamera[];
  contained_actions: TimedAction[];
}

export interface Caption {
  video_style: string;
  lighting: string;
  perspective_view: string;
  subjects_lifecycle: Subject[];
  init_frame_visual_description: string;
  events: CaptionEvent[];
  quality: {
    video_quality: string;
    text_logos_overlays: string | null;
    artifacts: null;
  };
}

const EPS = 0.01;
const SUBJECT_RE = /<\|Subject\d+\|>/g;

export function parseRange(s: string): [number, number] | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*to\s*(\d+(?:\.\d+)?)\s*$/.exec(s ?? "");
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return b > a ? [a, b] : null;
}

export const fmt = (n: number) => String(Math.round(n * 100) / 100);

/** Keys in the exact order the model expects. */
export function serializeCaption(c: Caption): string {
  const ordered = {
    video_style: c.video_style,
    lighting: c.lighting,
    perspective_view: c.perspective_view,
    subjects_lifecycle: c.subjects_lifecycle.map((s) => ({
      subject_id: s.subject_id,
      display_name: s.display_name,
      subject_attribute: s.subject_attribute,
    })),
    init_frame_visual_description: c.init_frame_visual_description,
    events: c.events.map((e) => ({
      event_index: e.event_index,
      time_range_sec: e.time_range_sec,
      event_description: e.event_description,
      camera_motion: e.camera_motion.map((m) => ({
        time_range_sec: m.time_range_sec,
        camera_motion: m.camera_motion,
      })),
      contained_actions: e.contained_actions.map((a) => ({
        time_range_sec: a.time_range_sec,
        action: a.action,
      })),
    })),
    quality: {
      video_quality: c.quality.video_quality,
      text_logos_overlays: c.quality.text_logos_overlays ?? null,
      artifacts: null,
    },
  };
  return JSON.stringify(ordered);
}

/** Rough token estimate; the hard limit is 1536 model tokens. */
export const estimateTokens = (s: string) => Math.ceil(s.length / 3.2);

/** Deterministic fixes that never need an LLM. */
export function normalizeCaption(c: Caption): Caption {
  return {
    ...c,
    events: c.events.map((e, i) => ({ ...e, event_index: i })),
    quality: {
      video_quality: c.quality?.video_quality || "high quality, sharp, realistic",
      text_logos_overlays: c.quality?.text_logos_overlays ?? null,
      artifacts: null,
    },
  };
}

/** Checks every rule the docs state. Returns human-readable errors (empty = valid). */
export function validateCaption(c: Caption, seconds: number): string[] {
  const errs: string[] = [];
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 20)
    errs.push(`seconds must be a whole number 5-20 (got ${seconds})`);

  for (const k of ["video_style", "lighting", "perspective_view", "init_frame_visual_description"] as const) {
    if (!c[k] || typeof c[k] !== "string") errs.push(`${k} must be a non-empty string`);
  }

  const ids = new Set<string>();
  for (const s of c.subjects_lifecycle ?? []) {
    if (!/^<\|Subject\d+\|>$/.test(s.subject_id)) errs.push(`bad subject_id "${s.subject_id}"`);
    ids.add(s.subject_id);
  }
  if (/<\|Subject/.test(c.init_frame_visual_description ?? ""))
    errs.push("init_frame_visual_description must not contain subject ids");

  if (!c.events?.length) errs.push("events must not be empty");
  let cursor = 0;
  (c.events ?? []).forEach((e, i) => {
    const where = `events[${i}]`;
    const r = parseRange(e.time_range_sec);
    if (!r) {
      errs.push(`${where}.time_range_sec "${e.time_range_sec}" is not "a to b"`);
      return;
    }
    if (Math.abs(r[0] - cursor) > EPS)
      errs.push(`${where} starts at ${r[0]} but previous event ended at ${cursor} (no gaps/overlaps allowed)`);
    cursor = r[1];
    if (/<\|/.test(e.event_description)) errs.push(`${where}.event_description must not contain <|...|> ids`);

    // camera motion must cover the event range contiguously
    let cc = r[0];
    if (!e.camera_motion?.length) errs.push(`${where}.camera_motion must not be empty`);
    for (const [j, m] of (e.camera_motion ?? []).entries()) {
      const mr = parseRange(m.time_range_sec);
      if (!mr) {
        errs.push(`${where}.camera_motion[${j}] bad time range`);
        continue;
      }
      if (Math.abs(mr[0] - cc) > EPS) errs.push(`${where}.camera_motion[${j}] must start at ${cc}`);
      cc = mr[1];
      const bad = m.camera_motion.filter((t) => !(CAMERA_TAGS as readonly string[]).includes(t));
      if (bad.length) errs.push(`${where}.camera_motion[${j}] unknown tags: ${bad.join(", ")}`);
      if (m.camera_motion.includes("static") && m.camera_motion.length > 1)
        errs.push(`${where}.camera_motion[${j}] "static" cannot combine with other tags`);
    }
    if (e.camera_motion?.length && Math.abs(cc - r[1]) > EPS)
      errs.push(`${where}.camera_motion must end at ${r[1]} (ends at ${cc})`);

    for (const [j, a] of (e.contained_actions ?? []).entries()) {
      const ar = parseRange(a.time_range_sec);
      if (!ar) errs.push(`${where}.contained_actions[${j}] bad time range`);
      else if (ar[0] < r[0] - EPS || ar[1] > r[1] + EPS)
        errs.push(`${where}.contained_actions[${j}] (${a.time_range_sec}) falls outside its event (${e.time_range_sec})`);
      for (const t of a.technique ?? [])
        if (!(t in PRIMITIVES)) errs.push(`${where}.contained_actions[${j}] unknown technique "${t}"`);
      for (const [x, y] of CONFLICTS)
        if (a.technique?.includes(x) && a.technique.includes(y))
          errs.push(
            `${where}.contained_actions[${j}] combines "${x}" and "${y}", which contradict each other in one time window; split it into two consecutive actions`,
          );
      const lead = /^\s*(<\|Subject\d+\|>)/.exec(a.action);
      if (!lead) errs.push(`${where}.contained_actions[${j}] must start with a subject id`);
      for (const id of a.action.match(SUBJECT_RE) ?? [])
        if (!ids.has(id)) errs.push(`${where}.contained_actions[${j}] uses undeclared ${id}`);
      for (const tok of a.action.match(/<\|[^|]*\|>/g) ?? [])
        if (!/^<\|Subject\d+\|>$/.test(tok))
          errs.push(`${where}.contained_actions[${j}] contains "${tok}": only subject ids use <|...|>; describe objects and landmarks in words`);
    }
  });
  if (c.events?.length && Math.abs(cursor - seconds) > EPS)
    errs.push(`events end at ${cursor}s but clip is ${seconds}s; ranges must cover 0 to ${seconds} exactly`);

  const tokens = estimateTokens(serializeCaption(c));
  if (tokens > 1400) errs.push(`caption is ~${tokens} tokens; must stay under 1536 (shorten descriptions)`);
  return errs;
}

/** Replace "<|Subject1|>" with its display name, for humans and for the verifier. */
export function humanize(text: string, subjects: Subject[]): string {
  return text.replace(SUBJECT_RE, (id) => subjects.find((s) => s.subject_id === id)?.display_name ?? id);
}
