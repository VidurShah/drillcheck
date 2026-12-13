import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import ffmpegPath from "ffmpeg-static";

export function ffmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) return reject(new Error("ffmpeg-static binary not found"));
    const p = spawn(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", ...args]);
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${err}`))));
  });
}

/** Scale + centre-crop to FastPAN2's 1248x704, exactly what the model will see. */
export const normalizeImage = (input: string, out: string) =>
  ffmpeg(["-i", input, "-vf", "scale=1248:704:force_original_aspect_ratio=increase,crop=1248:704", "-frames:v", "1", out]);

export const extractFrame = (video: string, t: number, out: string, width = 640) =>
  ffmpeg(["-ss", t.toFixed(3), "-i", video, "-frames:v", "1", "-vf", `scale=${width}:-2`, "-q:v", "3", out]);

export const extractLastFrame = (video: string, out: string) =>
  ffmpeg(["-sseof", "-0.1", "-i", video, "-frames:v", "1", "-update", "1", out]);

/** Concatenate the chosen clips into one video (re-encoded so params always match). */
export async function stitch(videos: string[], listFile: string, out: string) {
  await writeFile(listFile, videos.map((v) => `file '${v.replace(/'/g, "'\\''")}'`).join("\n"));
  await ffmpeg(["-f", "concat", "-safe", "0", "-i", listFile, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "24", out]);
}

/** Crop a normalized [x0,y0,x1,y1] region (padded, at least minFrac of the frame) and upscale it. */
export function cropRegion(
  input: string,
  box: number[],
  out: string,
  opts: { pad?: number; minFrac?: number; width?: number } = {},
) {
  const { pad = 0.15, minFrac = 0.2, width = 768 } = opts;
  const [x0, y0, x1, y1] = box;
  const w = Math.min(1, Math.max((x1 - x0) * (1 + 2 * pad), minFrac));
  const h = Math.min(1, Math.max((y1 - y0) * (1 + 2 * pad), minFrac));
  const x = Math.min(Math.max((x0 + x1) / 2 - w / 2, 0), 1 - w);
  const y = Math.min(Math.max((y0 + y1) / 2 - h / 2, 0), 1 - h);
  const f = (n: number) => n.toFixed(4);
  return ffmpeg(["-i", input, "-vf", `crop=iw*${f(w)}:ih*${f(h)}:iw*${f(x)}:ih*${f(y)},scale=${width}:-2`, "-frames:v", "1", "-q:v", "3", out]);
}
