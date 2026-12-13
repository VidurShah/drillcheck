import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join, normalize, sep } from "node:path";
import { Readable } from "node:stream";
import { runDir } from "@/lib/store";

const TYPES: Record<string, string> = {
  mp4: "video/mp4",
  png: "image/png",
  jpg: "image/jpeg",
  json: "application/json",
};

export async function GET(req: Request, ctx: RouteContext<"/api/runs/[id]/file/[...path]">) {
  const { id, path } = await ctx.params;
  const root = runDir(id);
  const file = normalize(join(root, ...path));
  if (!/^[\w-]+$/.test(id) || !file.startsWith(root + sep)) return new Response("bad path", { status: 400 });

  let size: number;
  try {
    size = (await stat(file)).size;
  } catch {
    return new Response("not found", { status: 404 });
  }
  const type = TYPES[file.split(".").pop() ?? ""] ?? "application/octet-stream";
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.get("range") ?? "");
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    const body = Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream;
    return new Response(body, {
      status: 206,
      headers: {
        "content-type": type,
        "content-length": String(end - start + 1),
        "content-range": `bytes ${start}-${end}/${size}`,
        "accept-ranges": "bytes",
      },
    });
  }
  const body = Readable.toWeb(createReadStream(file)) as ReadableStream;
  return new Response(body, {
    headers: { "content-type": type, "content-length": String(size), "accept-ranges": "bytes" },
  });
}
