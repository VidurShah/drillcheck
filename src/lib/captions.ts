// Step captions for the finished video. The script already says when every action happens,
// so subtitles cost nothing: offsets = sum of previous step lengths.

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { humanize, parseRange } from "./caption";
import { ffmpeg } from "./ffmpeg";
import type { RunState } from "./store";

export interface Cue {
  start: number;
  end: number;
  step: number; // 1-based
  stepTitle: string;
  status: string;
  text: string; // current action ("" between actions)
}

const FONT_BOLD = "/System/Library/Fonts/Supplemental/Arial Bold.ttf";
const FONT = "/System/Library/Fonts/Supplemental/Arial.ttf";

export function buildCues(run: RunState): Cue[] {
  const cues: Cue[] = [];
  let offset = 0;
  for (const s of run.steps) {
    const subjects = s.caption.subjects_lifecycle;
    const base = { step: s.index + 1, stepTitle: s.title, status: s.status };
    const actions = s.caption.events
      .flatMap((e) => e.contained_actions)
      .map((a) => ({ r: parseRange(a.time_range_sec), text: humanize(a.action, subjects) }))
      .filter((a): a is { r: [number, number]; text: string } => !!a.r)
      .sort((a, b) => a.r[0] - b.r[0]);
    let cursor = 0;
    for (const a of actions) {
      const [st, en] = [Math.max(a.r[0], cursor), Math.min(a.r[1], s.seconds)];
      if (st > cursor + 0.05) cues.push({ ...base, start: offset + cursor, end: offset + st, text: "" });
      if (en > st) cues.push({ ...base, start: offset + st, end: offset + en, text: a.text });
      cursor = Math.max(cursor, en);
    }
    if (cursor < s.seconds - 0.05) cues.push({ ...base, start: offset + cursor, end: offset + s.seconds, text: "" });
    offset += s.seconds;
  }
  return cues;
}

const ts = (t: number) => {
  const ms = Math.round(t * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
};

export function toVtt(cues: Cue[]): string {
  return (
    "WEBVTT\n\n" +
    cues
      .map((c) => `${ts(c.start)} --> ${ts(c.end)}\nStep ${c.step}: ${c.stepTitle}${c.text ? `\n${c.text}` : ""}\n`)
      .join("\n")
  );
}

/** Wrap to lines of at most n chars (drawtext does not wrap). */
function wrap(text: string, n: number): string {
  const lines: string[] = [];
  let line = "";
  for (const w of text.split(/\s+/)) {
    if ((line + " " + w).trim().length > n) {
      lines.push(line);
      line = w;
    } else line = (line + " " + w).trim();
  }
  if (line) lines.push(line);
  return lines.slice(0, 2).join("\n");
}

/**
 * Burn a lower-third into the video: step number + title, status tag, and the current action.
 * Text goes through textfile= so nothing needs escaping inside the filter graph.
 */
export async function burnCaptions(run: RunState, root: string, input: string, output: string) {
  const cues = buildCues(run);
  const filters: string[] = ["drawbox=x=0:y=ih-150:w=iw:h=150:color=black@0.62:t=fill"];
  let k = 0;
  const steps = new Map<number, { start: number; end: number; title: string; status: string }>();
  for (const c of cues) {
    const s = steps.get(c.step);
    if (s) s.end = c.end;
    else steps.set(c.step, { start: c.start, end: c.end, title: c.stepTitle, status: c.status });
  }
  const between = (a: number, b: number) => `enable='between(t,${a.toFixed(2)},${(b - 0.001).toFixed(2)})'`;

  for (const [n, s] of steps) {
    const title = join(root, `cap_${k++}.txt`);
    await writeFile(title, `STEP ${n} of ${steps.size}  ·  ${s.title.toUpperCase()}`);
    filters.push(
      `drawtext=fontfile='${FONT_BOLD}':textfile='${title}':fontcolor=white:fontsize=30:x=40:y=h-132:${between(s.start, s.end)}`,
    );
    const tag = join(root, `cap_${k++}.txt`);
    const verified = s.status === "verified";
    await writeFile(tag, verified ? "VERIFIED" : "NEEDS REVIEW");
    filters.push(
      `drawtext=fontfile='${FONT_BOLD}':textfile='${tag}':fontcolor=${verified ? "0x34d399" : "0xfbbf24"}:fontsize=22:x=w-tw-40:y=h-128:${between(s.start, s.end)}`,
    );
  }
  for (const c of cues) {
    if (!c.text) continue;
    const f = join(root, `cap_${k++}.txt`);
    await writeFile(f, wrap(c.text, 78));
    filters.push(
      `drawtext=fontfile='${FONT}':textfile='${f}':fontcolor=white@0.92:fontsize=25:line_spacing=6:x=40:y=h-86:${between(c.start, c.end)}`,
    );
  }
  // Progress bar that fills one segment per step (drawbox sizes are fixed per filter, so one box per step).
  const total = cues.at(-1)?.end ?? 1;
  filters.push(`drawbox=x=0:y=ih-6:w=iw:h=6:color=white@0.15:t=fill`);
  for (const s of steps.values())
    filters.push(
      `drawbox=x=0:y=ih-6:w=iw*${(s.end / total).toFixed(4)}:h=6:color=0x34d399@0.9:t=fill:${between(s.start, s.end)}`,
    );

  await ffmpeg(["-i", input, "-vf", filters.join(","), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "24", output]);
  return cues;
}

/** Writes captions.vtt, cues.json and final_captioned.mp4 next to final.mp4. */
export async function captionRun(run: RunState, root: string) {
  const cues = await burnCaptions(run, root, join(root, "final.mp4"), join(root, "final_captioned.mp4"));
  await writeFile(join(root, "captions.vtt"), toVtt(cues));
  return cues;
}
