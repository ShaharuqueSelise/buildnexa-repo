// Voice daily-log spike (throwaway, dev only, 8 Dec 2026). Answers three questions before the real
// feature is built (docs/ai/DAILY_LOG_VOICE_AGENT.md):
//   1. Can the signed-in user's own session (the httpOnly cookie, through blocksClient.http) call
//      Blocks speech-to-text and the "Daily log from voice" agent from the browser?
//   2. Does the agent's JSON answer format hold when it is called through the API?
//   3. How long does each step take (the credits per log are read from the console's Usage page)?
// Every call's status, time and raw answer is shown, so the result can be copied into the doc.
import { useRef, useState } from "react";
import { blocksClient } from "../../lib/blocks/client";
import { blocksConfig } from "../../lib/blocks/config";
import { ActionButton } from "../../shared/ui/ActionButton";
import { JsonPanel } from "../../shared/ui/JsonPanel";
import { PageHeader } from "../../shared/ui/PageHeader";

const AGENT_ID = "5b4c3f25-09ba-4c13-8f6f-27be1b1bd3f4";

const SAMPLE_CONTEXT = `COMPANIES:
Elektro Braun | Electrical
Hofmann Bau | Concrete
Glas Weber | Glazing
PLACES:
L2 | Level 2
L3 | Level 3
CORE | Stair core`;

const SAMPLE_TRANSCRIPT =
  "ok so today, uh, Electro Brown had four, no five electricians on level two pulling cable for the corridor lighting, eight hours. " +
  "Hofmann had six guys on the stair core doing the formwork for the landing. Concrete truck from Readymix Süd came at half seven, " +
  "twelve cubes, delivery note 4471. The crane was idle all afternoon because of the wind, so we lost about three hours on the formwork. " +
  "Building inspector Mrs Kaya came at ten to look at the fire stopping, left around eleven. Toolbox talk this morning on working at height. " +
  "Cold and windy, about two to six degrees, dry. Site was a bit wet in the morning. Oh and somebody from Weber was meant to measure the windows but didn't show.";

type Step = { name: string; status?: number; ms: number; ok: boolean; body: unknown; check?: string };

async function call(name: string, path: string, init: { body: unknown; headers?: Record<string, string> }): Promise<Step> {
  const started = performance.now();
  try {
    const res = await blocksClient.http.send(path, { method: "POST", body: init.body, headers: { Accept: "application/json", ...init.headers } });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* not JSON: keep the text */
    }
    return { name, status: res.status, ms: Math.round(performance.now() - started), ok: res.ok, body };
  } catch (error) {
    return { name, ms: Math.round(performance.now() - started), ok: false, body: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

// Does the agent's text parse as the daily-log JSON?
function checkAnswer(content: unknown): string {
  if (typeof content !== "string" || !content.trim()) return "no answer text";
  const text = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
  try {
    const o = JSON.parse(text) as Record<string, unknown>;
    const want = ["crews", "equipment", "deliveries", "visitors", "delays", "safety", "siteConditions", "weather", "notes", "unclear", "language"];
    const missing = want.filter((k) => !(k in o));
    const fenced = text !== content.trim() ? " (came wrapped in a code fence)" : "";
    return missing.length ? `JSON, but missing: ${missing.join(", ")}${fenced}` : `JSON with all ${want.length} fields${fenced}`;
  } catch {
    return "NOT JSON";
  }
}

export function VoiceSpikePage() {
  const [context, setContext] = useState(SAMPLE_CONTEXT);
  const [transcript, setTranscript] = useState(SAMPLE_TRANSCRIPT);
  const [steps, setSteps] = useState<Step[]>([]);
  const [busy, setBusy] = useState("");
  const [recording, setRecording] = useState(false);
  const [audio, setAudio] = useState<Blob | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);

  const add = (s: Step) => setSteps((all) => [s, ...all]);
  const message = () => `LOG DATE: ${new Date().toISOString().slice(0, 10)}\n${context.trim()}\nTRANSCRIPT:\n${transcript.trim()}`;

  async function startRecording() {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const r = new MediaRecorder(stream);
    chunks.current = [];
    r.ondataavailable = (e) => e.data.size && chunks.current.push(e.data);
    r.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      setAudio(new Blob(chunks.current, { type: r.mimeType || "audio/webm" }));
    };
    r.start();
    recorder.current = r;
    setRecording(true);
  }
  function stopRecording() {
    recorder.current?.stop();
    setRecording(false);
  }

  async function transcribe() {
    if (!audio) return;
    setBusy("stt");
    const form = new FormData();
    const ext = audio.type.includes("ogg") ? "ogg" : audio.type.includes("mp4") ? "m4a" : "webm";
    form.append("audioFile", audio, `voice.${ext}`);
    const s = await call(`Speech to text (${Math.round(audio.size / 1024)} KB ${audio.type})`, "/agents/v4/speech-to-text/transcribe", { body: form });
    const text = (s.body as { text?: string } | undefined)?.text;
    if (s.ok && text) setTranscript(text);
    s.check = text ? `${text.length} characters` : "no text";
    add(s);
    setBusy("");
  }

  async function openAiUserMode() {
    setBusy("openai");
    const s = await call("Agent via /v1/chat/completions (user mode)", "/agents/v4/v1/chat/completions", {
      headers: { "x-blocks-auth-mode": "user" },
      body: { model: AGENT_ID, messages: [{ role: "user", content: message() }], stream: false }
    });
    s.check = checkAnswer((s.body as { choices?: { message?: { content?: unknown } }[] } | undefined)?.choices?.[0]?.message?.content);
    add(s);
    setBusy("");
  }

  async function nativeCompletion() {
    setBusy("native");
    const s = await call("Agent via /collaboration/completion (temporary)", "/agents/v4/collaboration/completion", {
      body: { agentId: AGENT_ID, message: { content: message() }, isTemporary: true, isStream: false }
    });
    s.check = checkAnswer((s.body as { content?: unknown } | undefined)?.content);
    add(s);
    setBusy("");
  }

  return (
    <section className="page">
      <PageHeader title="Voice daily-log spike" subtitle={`Dev only. API ${blocksConfig.apiUrl}, agent ${AGENT_ID}. Nothing is saved to any log.`} />
      <div className="panel" style={{ display: "grid", gap: 12 }}>
        <strong>1. Speech to text</strong>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          {recording ? <ActionButton onClick={stopRecording}>Stop recording</ActionButton> : <ActionButton onClick={startRecording}>Record</ActionButton>}
          <input type="file" accept="audio/*" aria-label="Audio file" onChange={(e) => setAudio(e.target.files?.[0] ?? null)} />
          <ActionButton disabled={!audio || recording || Boolean(busy)} onClick={transcribe}>{busy === "stt" ? "Transcribing…" : "Transcribe"}</ActionButton>
          {audio ? <audio controls src={URL.createObjectURL(audio)} /> : <span className="muted">No recording yet. The sample transcript below works without one.</span>}
        </div>
        <strong>2. Message to the agent</strong>
        <label>Companies and places<textarea rows={8} value={context} onChange={(e) => setContext(e.target.value)} /></label>
        <label>Transcript<textarea rows={6} value={transcript} onChange={(e) => setTranscript(e.target.value)} /></label>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <ActionButton disabled={Boolean(busy)} onClick={openAiUserMode}>{busy === "openai" ? "Asking…" : "Ask agent (chat/completions)"}</ActionButton>
          <ActionButton disabled={Boolean(busy)} onClick={nativeCompletion}>{busy === "native" ? "Asking…" : "Ask agent (collaboration)"}</ActionButton>
        </div>
      </div>
      {steps.map((s, i) => (
        <div key={steps.length - i} className="panel" style={{ marginTop: 12 }}>
          <strong>{s.ok ? "OK" : "FAILED"} · {s.name}</strong>
          <div className="muted">HTTP {s.status ?? "none"} · {s.ms} ms{s.check ? ` · ${s.check}` : ""}</div>
          <JsonPanel value={s.body} />
        </div>
      ))}
    </section>
  );
}
