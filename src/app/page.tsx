"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Candidate, CheckResult, RunState, StepState } from "@/lib/store";

const SAMPLE = `How to use a portable fire extinguisher (PASS):
1. Grab the extinguisher from its wall mount and carry it toward the fire, stopping about 2-3 meters away.
2. PULL the safety pin out of the handle.
3. AIM the nozzle low, at the base of the fire, not at the flames.
4. SQUEEZE the handle slowly and evenly.
5. SWEEP the nozzle side to side across the base of the fire until it is out.`;

interface RunSummary {
  id: string;
  title: string;
  createdAt: number;
  mode: "live" | "mock";
  status: RunState["status"];
  steps: number;
  verified: number;
  photo: string;
}

export default function Home() {
  const [runId, setRunIdState] = useState<string | null>(null);
  // ?run=<id> makes a run linkable and survives reloads.
  useEffect(() => {
    const sync = () => setRunIdState(new URLSearchParams(location.search).get("run"));
    sync();
    addEventListener("popstate", sync);
    return () => removeEventListener("popstate", sync);
  }, []);
  const setRunId = (id: string | null) => {
    history.pushState(null, "", id ? `?run=${id}` : location.pathname);
    setRunIdState(id);
  };
  return (
    <main className="mx-auto w-full max-w-7xl px-6 py-8">
      <header className="mb-8 flex items-baseline justify-between border-b border-white/10 pb-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Drill<span className="text-emerald-400">Check</span>
          </h1>
          <p className="text-sm text-white/50">
            Written procedure + a photo of your real space → training video, verified step by step against its own script.
          </p>
        </div>
        {runId && (
          <button onClick={() => setRunId(null)} className="text-sm text-white/60 hover:text-white">
            ← new run
          </button>
        )}
      </header>
      {runId ? (
        <RunView id={runId} onOpen={setRunId} />
      ) : (
        <>
          <NewRun onStart={setRunId} />
          <History onOpen={setRunId} />
        </>
      )}
    </main>
  );
}

function NewRun({ onStart }: { onStart: (id: string) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [procedure, setProcedure] = useState(SAMPLE);
  const [seeds, setSeeds] = useState(3);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit() {
    if (!file) return setErr("Add a photo of the space first.");
    setBusy(true);
    setErr(null);
    const fd = new FormData();
    fd.set("photo", file);
    fd.set("procedure", procedure);
    fd.set("seeds", String(seeds));
    const res = await fetch("/api/runs", { method: "POST", body: fd });
    const j = await res.json();
    setBusy(false);
    if (!res.ok) return setErr(j.error ?? "failed to start");
    onStart(j.id);
  }

  return (
    <div className="grid gap-6 md:grid-cols-2">
      <label className="flex aspect-video cursor-pointer items-center justify-center overflow-hidden rounded-xl border border-dashed border-white/20 bg-white/[0.03] hover:border-emerald-400/60">
        {preview ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={preview} alt="" className="h-full w-full object-cover" />
        ) : (
          <span className="text-sm text-white/50">Photo of the real space (warehouse aisle, kitchen, ward…)</span>
        )}
        <input
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0] ?? null;
            setFile(f);
            setPreview(f ? URL.createObjectURL(f) : null);
          }}
        />
      </label>
      <div className="flex flex-col gap-3">
        <textarea
          value={procedure}
          onChange={(e) => setProcedure(e.target.value)}
          className="min-h-56 flex-1 rounded-xl border border-white/10 bg-white/[0.03] p-4 font-mono text-sm outline-none focus:border-emerald-400/60"
        />
        <div className="flex items-center gap-4">
          <label className="text-sm text-white/60">
            Takes per step{" "}
            <select
              value={seeds}
              onChange={(e) => setSeeds(Number(e.target.value))}
              className="ml-1 rounded bg-white/10 px-2 py-1"
            >
              {[1, 2, 3, 4].map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
          <button
            onClick={submit}
            disabled={busy}
            className="ml-auto rounded-lg bg-emerald-500 px-5 py-2 font-medium text-black hover:bg-emerald-400 disabled:opacity-50"
          >
            {busy ? "Starting…" : "Compile & render"}
          </button>
        </div>
        {err && <p className="text-sm text-red-400">{err}</p>}
      </div>
    </div>
  );
}

function History({ onOpen }: { onOpen: (id: string) => void }) {
  const [list, setList] = useState<RunSummary[] | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  async function remove(id: string) {
    const r = await fetch(`/api/runs/${id}`, { method: "DELETE" });
    if (r.ok) setList((l) => l?.filter((x) => x.id !== id) ?? null);
    else alertInline(id, (await r.json().catch(() => ({}))).error ?? "delete failed");
    setConfirming(null);
  }
  const [errors, setErrors] = useState<Record<string, string>>({});
  const alertInline = (id: string, msg: string) => setErrors((e) => ({ ...e, [id]: msg }));
  useEffect(() => {
    fetch("/api/runs", { cache: "no-store" })
      .then((r) => r.json())
      .then(setList)
      .catch(() => setList([]));
  }, []);
  if (!list?.length) return null;
  return (
    <section className="mt-12">
      <h2 className="mb-3 text-sm font-medium uppercase tracking-wide text-white/40">Past runs</h2>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {list.map((r) => (
          <div
            key={r.id}
            role="button"
            tabIndex={0}
            onClick={() => onOpen(r.id)}
            onKeyDown={(e) => e.key === "Enter" && onOpen(r.id)}
            className="group relative cursor-pointer overflow-hidden rounded-xl border border-white/10 bg-white/[0.02] text-left hover:border-emerald-400/60"
          >
            <button
              onClick={(e) => {
                e.stopPropagation();
                if (confirming === r.id) void remove(r.id);
                else setConfirming(r.id);
              }}
              onMouseLeave={() => confirming === r.id && setConfirming(null)}
              className={`absolute right-2 top-2 z-10 rounded-md px-2 py-1 text-xs font-medium transition-opacity ${
                confirming === r.id
                  ? "bg-red-500 text-white opacity-100"
                  : "bg-black/70 text-white/70 opacity-0 hover:text-white group-hover:opacity-100"
              }`}
            >
              {confirming === r.id ? "Delete run?" : "✕"}
            </button>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={fileUrl(r.id, r.photo)} alt="" className="aspect-video w-full object-cover opacity-80" />
            <div className="p-3">
              <div className="truncate text-sm font-medium">{r.title}</div>
              <div className="mt-1 flex items-center gap-2 text-xs text-white/45">
                <span className={r.mode === "live" ? "text-emerald-300" : "text-amber-300"}>{r.mode}</span>
                <span>·</span>
                <span>
                  {r.status === "done" ? `${r.verified}/${r.steps} verified` : r.status}
                </span>
                <span className="ml-auto">{new Date(r.createdAt).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}</span>
              </div>
              {errors[r.id] && <div className="mt-1 text-xs text-red-400">{errors[r.id]}</div>}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

const fileUrl = (id: string, p?: string) => (p ? `/api/runs/${id}/file/${p}` : undefined);

function RunView({ id, onOpen }: { id: string; onOpen: (id: string) => void }) {
  const [stopping, setStopping] = useState(false);
  const [run, setRun] = useState<RunState | null>(null);
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      const r = await fetch(`/api/runs/${id}`, { cache: "no-store" });
      if (r.ok && !stop) setRun(await r.json());
    };
    void tick();
    const t = setInterval(tick, 1500);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [id]);

  if (!run) return <p className="text-white/50">Loading…</p>;
  const live = run.status !== "done" && run.status !== "error" && run.status !== "stopped";
  const stop = async () => {
    setStopping(true);
    await fetch(`/api/runs/${id}/stop`, { method: "POST" });
  };
  const fork = async (fromStep: number, feedback: string) => {
    const r = await fetch(`/api/runs/${id}/fork`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fromStep, feedback }),
    });
    const j = await r.json();
    if (!r.ok) return (j.error as string) ?? "could not start";
    onOpen(j.id);
    return null;
  };

  return (
    <div className="flex flex-col gap-8">
      <section className="grid gap-6 md:grid-cols-[1.4fr_1fr]">
        <div>
          <div className="mb-2 flex items-center gap-3">
            <h2 className="text-xl font-semibold">{run.title ?? "Compiling…"}</h2>
            <span
              className={`rounded px-2 py-0.5 text-xs font-medium ${run.mode === "mock" ? "bg-amber-400/20 text-amber-300" : "bg-emerald-400/20 text-emerald-300"}`}
            >
              {run.mode === "mock" ? "MOCK RENDERER" : "FastPAN2 LIVE"}
            </span>
            <span className={`text-xs ${run.status === "stopped" ? "text-amber-300" : "text-white/40"}`}>
              {run.status}
              {live && "…"}
            </span>
            {live && (
              <button
                onClick={stop}
                disabled={stopping}
                className="ml-auto rounded-md border border-red-400/40 px-3 py-1 text-xs text-red-300 hover:bg-red-400/10 disabled:opacity-50"
              >
                {stopping ? "Stopping…" : "■ Stop run"}
              </button>
            )}
          </div>
          {run.parent && (
            <p className="mb-2 text-xs text-white/40">
              Started from step {run.parent.fromStep} of{" "}
              <button onClick={() => onOpen(run.parent!.id)} className="font-mono text-sky-300 hover:underline">
                {run.parent.id}
              </button>
              ;{" "}
              {run.parent.fromStep === 1 ? "every step re-rendered" : run.parent.fromStep === 2 ? "step 1 kept" : `steps 1–${run.parent.fromStep - 1} kept`}.
            </p>
          )}
          {run.final ? (
            <FinalPlayer run={run} />
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={fileUrl(id, run.photo)} alt="" className="w-full rounded-xl opacity-60" />
          )}
        </div>
        <div className="flex flex-col gap-4">
          {run.report && <Report run={run} />}
          {!!run.landmarks?.length && (
            <div className="rounded-xl bg-white/[0.03] p-3">
              <p className="mb-2 text-xs uppercase tracking-wide text-white/40">Landmarks in your photo</p>
              <div className="flex flex-wrap gap-2">
                {run.landmarks.map((l) => (
                  <div key={l.id} className="w-28 text-[11px] text-white/55">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={fileUrl(id, l.crop)} alt="" className="mb-1 h-16 w-28 rounded object-cover ring-1 ring-sky-400/50" />
                    <span className="font-mono text-sky-300">{l.id}</span> {l.name}
                  </div>
                ))}
              </div>
            </div>
          )}
          {run.final && <StepList run={run} />}
          {run.error && <p className="rounded-lg bg-red-500/10 p-3 text-sm text-red-300">{run.error}</p>}
          <Log run={run} />
        </div>
      </section>

      {run.steps.map((s) => (
        <StepCard key={s.index} runId={id} step={s} canFork={!live} onFork={fork} />
      ))}
    </div>
  );
}

// Player time is shared with the step list so the list follows the video and can seek it.
const player = {
  listeners: new Set<(t: number) => void>(),
  video: null as HTMLVideoElement | null,
  seek(t: number) {
    if (this.video) {
      this.video.currentTime = t + 0.01;
      void this.video.play();
    }
  },
};

function FinalPlayer({ run }: { run: RunState }) {
  const [burned, setBurned] = useState(true);
  const ref = useRef<HTMLVideoElement>(null);
  const src = burned && run.captioned ? run.captioned : run.final!;
  useEffect(() => {
    player.video = ref.current;
  });
  return (
    <div>
      <video
        ref={ref}
        key={src}
        src={fileUrl(run.id, src)}
        controls
        className="w-full rounded-xl bg-black"
        onTimeUpdate={(e) => player.listeners.forEach((l) => l(e.currentTarget.currentTime))}
      />
      <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-white/50">
        {run.captioned && (
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={burned} onChange={(e) => setBurned(e.target.checked)} />
            step captions on video
          </label>
        )}
        <span className="ml-auto flex gap-3">
          {run.captioned && (
            <a className="hover:text-white" href={fileUrl(run.id, run.captioned)} download>
              ↓ captioned mp4
            </a>
          )}
          <a className="hover:text-white" href={fileUrl(run.id, run.final)} download>
            ↓ clean mp4
          </a>
          {run.cues && (
            <a className="hover:text-white" href={fileUrl(run.id, "captions.vtt")} download>
              ↓ subtitles (.vtt)
            </a>
          )}
        </span>
      </div>
    </div>
  );
}

function StepList({ run }: { run: RunState }) {
  const [t, setT] = useState(0);
  useEffect(() => {
    const l = (x: number) => setT(x);
    player.listeners.add(l);
    return () => void player.listeners.delete(l);
  }, []);
  const steps = useMemo(
    () =>
      run.steps.map((s, i) => {
        const start = run.steps.slice(0, i).reduce((n, p) => n + p.seconds, 0);
        return { ...s, start, end: start + s.seconds };
      }),
    [run.steps],
  );
  const cue = run.cues?.find((c) => t >= c.start && t < c.end);
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.02] p-2">
      {steps.map((s) => {
        const active = t >= s.start && t < s.end;
        return (
          <button
            key={s.index}
            onClick={() => player.seek(s.start)}
            className={`block w-full rounded-lg p-2.5 text-left transition-colors ${active ? "bg-emerald-400/10" : "hover:bg-white/[0.04]"}`}
          >
            <span className="flex items-center gap-2">
              <span className={`font-mono text-xs ${active ? "text-emerald-300" : "text-white/35"}`}>{s.index + 1}</span>
              <span className={`text-sm ${active ? "font-medium text-white" : "text-white/70"}`}>{s.title}</span>
              <span className={`ml-auto rounded px-1.5 text-[10px] uppercase ${STATUS_STYLE[s.status]}`}>{s.status}</span>
            </span>
            {active && cue?.text && <span className="mt-1 block pl-5 text-xs text-white/55">{cue.text}</span>}
          </button>
        );
      })}
    </div>
  );
}

function Report({ run }: { run: RunState }) {
  const r = run.report!;
  const stat = (label: string, value: string, good?: boolean) => (
    <div className="rounded-lg bg-white/[0.04] p-3">
      <div className={`text-2xl font-semibold ${good === false ? "text-amber-300" : "text-emerald-300"}`}>{value}</div>
      <div className="text-xs text-white/50">{label}</div>
    </div>
  );
  return (
    <div className="grid grid-cols-2 gap-2">
      {stat("steps verified", `${r.stepsVerified}/${r.stepsTotal}`, r.stepsVerified === r.stepsTotal)}
      {stat("action checks passed", `${r.checksPassed}/${r.checksTotal}`, r.checksPassed === r.checksTotal)}
      {stat("clips rendered", String(r.renders))}
      {stat("scripts self-repaired", String(r.repairs + (run.compile?.errorsFixed.length ? 1 : 0)))}
    </div>
  );
}

function Log({ run }: { run: RunState }) {
  return (
    <div className="max-h-72 overflow-auto rounded-lg bg-black/40 p-3 font-mono text-xs leading-relaxed text-white/60">
      {run.logs.map((l, i) => (
        <div key={i}>
          <span className="text-white/30">{new Date(l.t).toLocaleTimeString()} </span>
          {l.msg}
        </div>
      ))}
    </div>
  );
}

const STATUS_STYLE: Record<StepState["status"], string> = {
  pending: "bg-white/10 text-white/50",
  running: "bg-sky-400/20 text-sky-300",
  verified: "bg-emerald-400/20 text-emerald-300",
  flagged: "bg-amber-400/20 text-amber-300",
  failed: "bg-red-400/20 text-red-300",
};

function StepCard({
  runId,
  step,
  canFork,
  onFork,
}: {
  runId: string;
  step: StepState;
  canFork: boolean;
  onFork: (fromStep: number, feedback: string) => Promise<string | null>; // resolves to an error message, if any
}) {
  const [showScript, setShowScript] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  // null = follow the status (open while it needs attention); a click pins it open/closed
  const [pinned, setPinned] = useState<boolean | null>(null);
  const open = pinned ?? (step.status === "running" || step.status === "flagged" || step.status === "failed");
  const chosen = step.candidates.find((c) => c.id === step.chosen);
  const checks = chosen?.checks ?? [];
  const passed = checks.filter((k) => k.visible && k.confidence >= 0.6).length;
  return (
    <section className="rounded-2xl border border-white/10 bg-white/[0.02] p-5">
      <div className={`flex flex-wrap items-center gap-3 ${open ? "mb-3" : ""}`}>
        <button
          onClick={() => setPinned(!open)}
          aria-expanded={open}
          className="flex items-center gap-3 text-left hover:opacity-80"
        >
          <span className={`text-white/40 transition-transform ${open ? "rotate-90" : ""}`}>▶</span>
          <span className="font-mono text-sm text-white/40">STEP {step.index + 1}</span>
          <h3 className="font-semibold">{step.title}</h3>
        </button>
        <span className={`rounded px-2 py-0.5 text-xs font-medium uppercase ${STATUS_STYLE[step.status]}`}>
          {step.status}
        </span>
        <span className="text-xs text-white/40">
          {step.seconds}s · attempt {step.attempts || 0}
          {step.history.length > 0 && " · script repaired"}
          {checks.length > 0 && ` · ${passed}/${checks.length} checks`}
          {step.candidates.length > 0 && ` · ${step.candidates.length} take${step.candidates.length > 1 ? "s" : ""}`}
        </span>
        {open && (
          <button onClick={() => setShowScript((v) => !v)} className="ml-auto text-xs text-white/50 hover:text-white">
            {showScript ? "hide" : "show"} script
          </button>
        )}
      </div>
      {open && (
        <>
      <p className="mb-4 text-sm text-white/60">{step.instruction}</p>
      {showScript && (
        <pre className="mb-4 max-h-80 overflow-auto rounded-lg bg-black/50 p-3 text-xs text-white/70">
          {JSON.stringify(step.caption, null, 2)}
        </pre>
      )}
      {!!step.feedback?.length && (
        <div className="mb-4 rounded-lg border border-sky-400/30 bg-sky-400/[0.05] p-3 text-xs text-sky-100/80">
          <span className="mb-1 block uppercase tracking-wide text-sky-300/80">Reviewer feedback (checked as “FIXED:”)</span>
          {step.feedback.map((f, i) => (
            <span key={i} className="block">“{f}”</span>
          ))}
        </div>
      )}
      {canFork && (
        <div className="mb-4 flex flex-col gap-2 rounded-lg bg-white/[0.03] p-3 md:flex-row md:items-start">
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
            placeholder={`Feedback on step ${step.index + 1} (optional), e.g. “he never actually pulls the pin out”`}
            className="flex-1 resize-y rounded-md border border-white/10 bg-black/40 p-2 text-sm text-white/80 placeholder:text-white/25"
          />
          <div className="flex flex-col gap-1">
            <button
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setErr("");
                const e = await onFork(step.index + 1, note);
                setBusy(false);
                if (e) setErr(e);
              }}
              className="rounded-md bg-sky-500/80 px-3 py-2 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
            >
              {busy ? "Starting…" : `↻ Re-run from step ${step.index + 1}`}
            </button>
            <span className="text-[10px] text-white/35">
              {step.index > 0 ? `keeps steps 1–${step.index}, new run` : "re-renders every step, new run"}
            </span>
            {err && <span className="text-[11px] text-red-300">{err}</span>}
          </div>
        </div>
      )}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {step.candidates.map((c) => (
          <CandidateCard key={c.id} runId={runId} c={c} chosen={step.chosen === c.id} />
        ))}
      </div>
        </>
      )}
    </section>
  );
}

function CandidateCard({ runId, c, chosen }: { runId: string; c: Candidate; chosen: boolean }) {
  return (
    <div
      className={`rounded-xl border p-3 ${chosen ? "border-emerald-400/70 bg-emerald-400/[0.04]" : "border-white/10"} ${c.status === "done" && !chosen ? "opacity-70" : ""}`}
    >
      <div className="mb-2 flex items-center gap-2 text-xs">
        <span className="font-mono text-white/50">
          seed {c.seed} · try {c.attempt}
        </span>
        {chosen && <span className="rounded bg-emerald-400 px-1.5 text-black">CHOSEN</span>}
        <span className="ml-auto text-white/50">
          {c.status === "done" ? `score ${c.score?.toFixed(2)}` : c.status}
          {c.renderMs ? ` · ${(c.renderMs / 1000).toFixed(0)}s` : ""}
        </span>
      </div>
      {c.video ? (
        <video src={fileUrl(runId, c.video)} controls muted loop className="mb-2 w-full rounded-lg bg-black" />
      ) : (
        <div className="mb-2 flex aspect-video items-center justify-center rounded-lg bg-white/[0.04] text-xs text-white/40">
          {c.status === "failed" ? c.error : `${c.status}…`}
        </div>
      )}
      {c.checks?.map((k) => (
        <div key={k.index} className="mb-2">
          <div className="flex items-start gap-2 text-xs">
            <span className={k.visible && k.confidence >= 0.6 ? "text-emerald-400" : k.unverifiable ? "text-amber-300" : "text-red-400"}>
              {k.visible && k.confidence >= 0.6 ? "✓" : k.unverifiable ? "?" : "✗"}
            </span>
            <span className="flex-1">
              <span className="text-white/80">{k.action}</span>{" "}
              <span className="font-mono text-white/30">@{k.range}s</span>
              <span className="block text-white/45">{k.reason}</span>
              {k.evidence && <span className="block text-white/30 italic">{k.evidence}</span>}
              {k.landmark && (
                <span className="mt-1 flex items-center gap-2 text-white/40">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={fileUrl(runId, k.landmark.crop)} alt="" className="h-10 rounded ring-1 ring-sky-400/60" />
                  must happen at: {k.landmark.name}
                </span>
              )}
              {!!k.endState?.length && (
                <span className="mt-1 block font-mono text-[11px]">
                  {k.endState.map((o, i) => (
                    <span key={i} className={`block ${o.as_required ? "text-emerald-300/70" : "text-red-300/80"}`}>
                      {o.as_required ? "✓" : "✗"} {o.object}: <span className="text-white/40">{o.before}</span> → {o.after}
                    </span>
                  ))}
                </span>
              )}
              {k.zoom && (
                <span className="mt-1 block">
                  <span className="flex gap-1">
                    {k.zoom.frames.map((f) => (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img key={f} src={fileUrl(runId, f)} alt="" className="h-16 rounded ring-1 ring-white/20" />
                    ))}
                  </span>
                  <span className={k.zoom.verdict === "yes" ? "text-emerald-400/70" : k.zoom.verdict === "no" ? "text-red-400/70" : "text-amber-300/80"}>
                    zoomed check: {k.zoom.verdict === "cannot_tell" ? "can't tell" : k.zoom.verdict}
                  </span>{" "}
                  <span className="text-white/30 italic">{k.zoom.reason}</span>
                </span>
              )}
              {k.technique && <Technique t={k.technique} />}
            </span>
          </div>
          <div className="mt-1 flex gap-1 pl-4">
            {k.frames.map((f, j) => (
              <div key={f} className="relative h-12 shrink-0">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={fileUrl(runId, f)} alt="" className="h-12 rounded" />
                {k.box && j === k.frames.length - 1 && (
                  <div
                    className={`absolute border-2 ${k.visible ? "border-emerald-400" : "border-red-400"}`}
                    style={{
                      left: `${k.box[0] * 100}%`,
                      top: `${k.box[1] * 100}%`,
                      width: `${(k.box[2] - k.box[0]) * 100}%`,
                      height: `${(k.box[3] - k.box[1]) * 100}%`,
                    }}
                  />
                )}
              </div>
            ))}
            {k.actorHeight !== undefined && (
              <span className="self-end font-mono text-[10px] text-white/35">
                actor {Math.round(k.actorHeight * 100)}% of frame
              </span>
            )}
          </div>
        </div>
      ))}
      {c.canary && (
        <p className={`text-xs ${c.canary.tripped ? "text-red-400" : "text-white/35"}`}>
          {c.canary.tripped ? "⚠ canary tripped — verifier hallucinated " : "canary held: "}
          <span className="italic">“{c.canary.action}”</span>
        </p>
      )}
      {c.continuity && !c.continuity.ok && <p className="text-xs text-amber-300">continuity: {c.continuity.reason}</p>}
      {c.artifacts?.severe && <p className="text-xs text-amber-300">artifacts: {c.artifacts.reason}</p>}
    </div>
  );
}

const METRIC_NAME: Record<string, string> = {
  knee_angle: "knee angle °",
  hip_angle: "hip angle °",
  trunk_lean: "back lean °",
  hip_height: "hip height",
  wrist_height: "hand height",
  hands_out: "hands-to-body",
  twist: "twist °",
  box_height: "size in frame",
};

function Technique({ t }: { t: NonNullable<CheckResult["technique"]> }) {
  const metrics = [...new Set(t.rules.map((r) => r.metric))];
  return (
    <span className="mt-1.5 block rounded-md border border-white/10 bg-black/30 p-2">
      <span className="mb-1 flex items-center gap-2 text-[10px] uppercase tracking-wide text-white/40">
        measured technique (pose)
        <span className={t.pass ? "text-emerald-400" : "text-red-400"}>
          {t.pass ? "pass" : t.measurable ? "fail" : "not measurable"}
        </span>
        <span className="ml-auto normal-case">{t.samples} frames</span>
      </span>
      {t.rules.map((r, i) => (
        <span key={i} className="block font-mono text-[11px]">
          <span className={r.pass ? "text-emerald-400" : "text-red-400"}>{r.pass ? "✓" : "✗"}</span>{" "}
          <span className="text-white/70">{r.label}</span>{" "}
          <span className="text-white/40">
            → {r.measured ?? "n/a"}
          </span>
        </span>
      ))}
      <span className="mt-1 grid grid-cols-2 gap-1">
        {metrics.map((m) => (
          <Chart
            key={m}
            metric={m}
            points={t.series[m] ?? []}
            window={t.window}
            thresholds={t.rules.filter((r) => r.metric === m).map((r) => ({ value: r.value, pass: r.pass }))}
          />
        ))}
      </span>
    </span>
  );
}

function Chart({
  metric,
  points,
  window,
  thresholds,
}: {
  metric: string;
  points: [number, number][];
  window: [number, number];
  thresholds: { value: number; pass: boolean }[];
}) {
  const W = 160;
  const H = 54;
  if (points.length < 2) return <span className="text-[10px] text-white/30">{METRIC_NAME[metric]}: no data</span>;
  const tMax = Math.max(...points.map((p) => p[0]), window[1]);
  const vals = [...points.map((p) => p[1]), ...thresholds.map((t) => t.value)];
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const pad = (hi - lo) * 0.1 || 1;
  const x = (t: number) => (t / tMax) * W;
  const y = (v: number) => H - ((v - (lo - pad)) / (hi - lo + 2 * pad)) * H;
  return (
    <span className="block">
      <svg viewBox={`0 0 ${W} ${H}`} className="h-14 w-full rounded bg-white/[0.03]">
        <rect x={x(window[0])} width={x(window[1]) - x(window[0])} y={0} height={H} fill="rgba(52,211,153,0.08)" />
        {thresholds.map((th, i) => (
          <line
            key={i}
            x1={0}
            x2={W}
            y1={y(th.value)}
            y2={y(th.value)}
            stroke={th.pass ? "rgba(52,211,153,0.6)" : "rgba(248,113,113,0.7)"}
            strokeDasharray="3 3"
          />
        ))}
        <polyline
          fill="none"
          stroke="white"
          strokeOpacity={0.85}
          strokeWidth={1.5}
          points={points.map(([t, v]) => `${x(t).toFixed(1)},${y(v).toFixed(1)}`).join(" ")}
        />
      </svg>
      <span className="block text-[10px] text-white/40">{METRIC_NAME[metric] ?? metric}</span>
    </span>
  );
}
