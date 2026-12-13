import { readFile } from "node:fs/promises";
import type { z } from "zod";

const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const URL_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

export type Part = { text: string } | { inline_data: { mime_type: string; data: string } };

export async function imagePart(path: string): Promise<Part> {
  const data = (await readFile(path)).toString("base64");
  const mime = path.endsWith(".png") ? "image/png" : path.endsWith(".webp") ? "image/webp" : "image/jpeg";
  return { inline_data: { mime_type: mime, data } };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = (fenced ? fenced[1] : text).trim();
  return JSON.parse(body);
}

/**
 * Ask Gemini for JSON and validate it with zod. On a parse/shape error, the error
 * is sent back to the model once so it can fix its own output.
 */
export async function geminiJson<T>(
  parts: Part[],
  schema: z.ZodType<T>,
  opts: { temperature?: number; system?: string } = {},
): Promise<T> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is not set");

  const contents: { role: string; parts: Part[] }[] = [{ role: "user", parts }];
  let lastError = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(`${URL_BASE}/${MODEL}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        contents,
        ...(opts.system ? { system_instruction: { parts: [{ text: opts.system }] } } : {}),
        generationConfig: {
          responseMimeType: "application/json",
          temperature: opts.temperature ?? 0.4,
        },
      }),
    });
    if (res.status === 429 || res.status >= 500) {
      lastError = `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
      await sleep(5000 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 500)}`);
    const json = await res.json();
    const text: string =
      json.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text ?? "").join("") ?? "";
    try {
      return schema.parse(extractJson(text));
    } catch (err) {
      lastError = `invalid output: ${String(err).slice(0, 600)} | text: ${text.slice(0, 300)}`;
      contents.push({ role: "model", parts: [{ text }] });
      contents.push({
        role: "user",
        parts: [{ text: `That output was invalid: ${String(err).slice(0, 1500)}\nReturn the corrected JSON only.` }],
      });
    }
  }
  throw new Error(`Gemini failed after 4 attempts. Last error: ${lastError}`);
}
