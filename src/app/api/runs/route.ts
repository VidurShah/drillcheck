import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeImage } from "@/lib/ffmpeg";
import { runPipeline } from "@/lib/pipeline";
import { isMock } from "@/lib/reactor";
import { type RunState, runDir, runs, save } from "@/lib/store";

export async function POST(req: Request) {
  const form = await req.formData();
  const photo = form.get("photo");
  const procedure = String(form.get("procedure") ?? "").trim();
  const seeds = Math.min(
    4,
    Math.max(1, Number(form.get("seeds") ?? process.env.SEEDS_PER_STEP ?? 3)),
  );
  if (!(photo instanceof File) || !procedure)
    return Response.json(
      { error: "photo and procedure are required" },
      { status: 400 },
    );

  const id = randomUUID().slice(0, 8);
  const dir = runDir(id);
  await mkdir(dir, { recursive: true });
  const raw = join(dir, `upload_${photo.name.replace(/[^\w.-]/g, "_")}`);
  await writeFile(raw, Buffer.from(await photo.arrayBuffer()));
  try {
    await normalizeImage(raw, join(dir, "start.png"));
  } catch {
    return Response.json(
      { error: "could not read that image (try JPEG or PNG)" },
      { status: 400 },
    );
  }

  const run: RunState = {
    id,
    createdAt: Date.now(),
    mode: isMock() ? "mock" : "live",
    status: "compiling",
    procedure,
    photo: "start.png",
    seeds,
    steps: [],
    logs: [],
  };
  runs.set(id, run);
  save(run);
  void runPipeline(run); // long-running; the client polls GET /api/runs/:id
  return Response.json({ id });
}

/** Past runs, newest first (summaries only). */
export async function GET() {
  const { readdir } = await import("node:fs/promises");
  const { RUNS_DIR, loadRun } = await import("@/lib/store");
  let ids: string[] = [];
  try {
    ids = await readdir(RUNS_DIR);
  } catch {
    return Response.json([]);
  }
  const list = ids.map((id) => {
    const r = loadRun(id);
    if (!r) return null;
    return {
      id: r.id,
      title: r.title ?? r.procedure.split("\n")[0].slice(0, 80),
      createdAt: r.createdAt,
      mode: r.mode,
      status: r.status,
      steps: r.steps.length,
      verified: r.steps.filter((s) => s.status === "verified").length,
      photo: r.photo,
    };
  });
  return Response.json(
    list.filter((x) => x !== null).sort((a, b) => b.createdAt - a.createdAt),
    { headers: { "cache-control": "no-store" } },
  );
}
