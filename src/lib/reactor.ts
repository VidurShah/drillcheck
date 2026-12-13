import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { extractLastFrame, ffmpeg } from "./ffmpeg";

const BASE = process.env.REACTOR_BASE || "https://api.reactor.inc";
const MODEL = "reactor/fast-pan2";

export const isMock = () => !process.env.REACTOR_API_KEY;

export interface RenderInput {
  caption: string; // single-line JSON caption (raw mode)
  seconds: number;
  seed: number;
  startingFrame: string; // local path
  outDir: string;
  signal?: AbortSignal; // stop: no new submissions, stop waiting on running ones
}
export interface RenderOutput {
  video: string;
  lastFrame: string;
  resultJson?: unknown;
  generationId?: string;
  ms: number;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), r()), { once: true });
  });
const halt = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new Error("stopped by user");
};
const auth = () => ({ authorization: `Bearer ${process.env.REACTOR_API_KEY}` });

// ---- rate limit: token bucket, burst 3, refill 10/min (Reactor defaults) ----
let tokens = 3;
let last = Date.now();
let queue: Promise<void> = Promise.resolve();
function acquire(): Promise<void> {
  const p = queue.then(async () => {
    for (;;) {
      const now = Date.now();
      tokens = Math.min(3, tokens + ((now - last) * 10) / 60000);
      last = now;
      if (tokens >= 1) {
        tokens -= 1;
        return;
      }
      await sleep(Math.ceil(((1 - tokens) * 60000) / 10) + 25);
    }
  });
  queue = p.catch(() => {});
  return p;
}

// ---- file upload (cached per local path: seeds of one step share a start frame) ----
const uploads = new Map<string, Promise<string>>();
function upload(path: string): Promise<string> {
  if (!uploads.has(path)) uploads.set(path, doUpload(path));
  return uploads.get(path)!;
}
async function doUpload(path: string): Promise<string> {
  const bytes = await readFile(path);
  const mime = path.endsWith(".png") ? "image/png" : "image/jpeg";
  const res = await fetch(`${BASE}/files`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ name: basename(path), size: (await stat(path)).size, mime_type: mime }),
  });
  if (!res.ok) throw new Error(`Reactor upload declare ${res.status}: ${await res.text()}`);
  const j = await res.json();
  const fileId: string = j.file_id ?? j.id;
  const putUrl: string = j.presigned_url ?? j.upload_url ?? j.url;
  const put = await fetch(putUrl, { method: "PUT", headers: { "content-type": mime }, body: bytes });
  if (!put.ok) throw new Error(`Reactor upload PUT ${put.status}`);
  return fileId;
}

async function download(url: string, to: string) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`download ${r.status}`);
  await writeFile(to, Buffer.from(await r.arrayBuffer()));
}

export async function render(input: RenderInput): Promise<RenderOutput> {
  return isMock() ? renderMock(input) : renderLive(input);
}

async function renderLive(i: RenderInput): Promise<RenderOutput> {
  const t0 = Date.now();
  halt(i.signal);
  const fileId = await upload(i.startingFrame);

  let id: string | undefined;
  for (let attempt = 0; attempt < 5 && !id; attempt++) {
    await acquire();
    halt(i.signal); // never submit a new generation after a stop
    const res = await fetch(`${BASE}/generations`, {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        input: { prompt: i.caption, seconds: i.seconds, seed: i.seed, starting_frame: fileId, prompt_mode: "raw" },
      }),
    });
    if (res.status === 429) {
      await sleep(Number(res.headers.get("retry-after") ?? 10) * 1000, i.signal);
      continue;
    }
    // Never blindly resubmit on other errors: the generation may already be running.
    if (!res.ok) throw new Error(`Reactor create ${res.status}: ${(await res.text()).slice(0, 400)}`);
    id = (await res.json()).id;
  }
  if (!id) throw new Error("Reactor create: rate-limited too many times");

  const deadline = Date.now() + 15 * 60_000;
  for (;;) {
    halt(i.signal); // Reactor has no cancel endpoint: the generation finishes on their side, we stop waiting
    if (Date.now() > deadline) throw new Error(`generation ${id} timed out`);
    const res = await fetch(`${BASE}/generations/${id}`, { headers: auth() });
    // 429/503 are failed polls, not failed generations: keep waiting.
    if (!res.ok && res.status !== 429 && res.status !== 503) throw new Error(`Reactor poll ${res.status}`);
    const g = res.ok ? await res.json() : null;
    if (g?.status === "failed") throw new Error(`generation failed: ${g.error?.code} ${g.error?.message}`);
    if (g?.status === "succeeded") {
      const files: { name: string; url: string }[] = g.files ?? [];
      const get = (n: string) => files.find((f) => f.name === n)?.url;
      const video = join(i.outDir, "output.mp4");
      const lastFrame = join(i.outDir, "last_frame.png");
      await download(get("output.mp4")!, video);
      const lf = get("last_frame.png");
      if (lf) await download(lf, lastFrame);
      else await extractLastFrame(video, lastFrame);
      let resultJson: unknown;
      const rj = get("result.json");
      if (rj) {
        resultJson = await (await fetch(rj)).json();
        await writeFile(join(i.outDir, "result.json"), JSON.stringify(resultJson, null, 2));
      }
      return { video, lastFrame, resultJson, generationId: id, ms: Date.now() - t0 };
    }
    const ra = Number(res.headers.get("retry-after"));
    await sleep(ra > 0 ? ra * 1000 : 5000, i.signal);
  }
}

/** Fake clip: a slow push-in on the start frame. Exercises the pipeline end to end. */
async function renderMock(i: RenderInput): Promise<RenderOutput> {
  const t0 = Date.now();
  await sleep(1500 + Math.random() * 2500, i.signal);
  halt(i.signal);
  const frames = i.seconds * 24 + 1;
  const drift = (i.seed % 3) - 1; // seeds look slightly different
  const video = join(i.outDir, "output.mp4");
  const lastFrame = join(i.outDir, "last_frame.png");
  await ffmpeg([
    "-i", i.startingFrame,
    "-vf",
    `scale=2496:1408,zoompan=z='1+0.12*on/${frames}':x='iw/2-(iw/zoom/2)+${drift}*on*0.6':y='ih/2-(ih/zoom/2)':d=${frames}:s=1248x704:fps=24`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", video,
  ]);
  await extractLastFrame(video, lastFrame);
  return { video, lastFrame, ms: Date.now() - t0 };
}
