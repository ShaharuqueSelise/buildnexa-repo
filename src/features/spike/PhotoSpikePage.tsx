// Photo-to-punch-item spike (throwaway, dev only, 9 Dec 2026). Part 1 of
// docs/ai/PUNCH_FROM_PHOTO_AGENT.md: can a Blocks Agent be sent a photo through the user-mode
// chat-completions endpoint, how long does it take, and does it really look at the picture?
// Until the "Punch item from photo" agent exists, the voice agent can be used: its notes field then
// shows whether the model described the photo. Every call's status, time and raw answer is shown.
import { useState } from "react";
import { askAgent, photoDataUrl, replyText } from "../../lib/ai/agents";
import type { AgentContent } from "../../lib/ai/agents";
import { blocksConfig } from "../../lib/blocks/config";
import { ActionButton } from "../../shared/ui/ActionButton";
import { JsonPanel } from "../../shared/ui/JsonPanel";
import { PageHeader } from "../../shared/ui/PageHeader";
import { PhotoDirectQuery } from "./PhotoDirectQuery";
import { PhotoAttachments } from "./PhotoAttachments";

const VOICE_AGENT = "5b4c3f25-09ba-4c13-8f6f-27be1b1bd3f4";

const PUNCH_MESSAGE = `TRADES:
EL | Electrical
PL | Plumbing
DR | Drywall
PA | Paint
FL | Flooring
CA | Carpentry
RECENT TITLES:
Crack in the tank wall
Missing skirting in corridor
PLACE:
Level 2 · Bathroom 2`;

// For the voice agent: its schema has no photo field, so ask for the description in notes.
const VOICE_MESSAGE = `LOG DATE: ${new Date().toISOString().slice(0, 10)}
COMPANIES:
PLACES:
TRANSCRIPT:
Photo check. In the notes, describe in one or two sentences exactly what you can see in the attached photo. If there is no photo attached, write in the notes: NO PHOTO RECEIVED.`;

type Step = { name: string; status?: number; ms: number; ok: boolean; body: unknown; check?: string };

export function PhotoSpikePage() {
  const [agentId, setAgentId] = useState(VOICE_AGENT);
  const [text, setText] = useState(VOICE_MESSAGE);
  const [file, setFile] = useState<File | null>(null);
  const [side, setSide] = useState(1024);
  const [steps, setSteps] = useState<Step[]>([]);
  const [busy, setBusy] = useState(false);
  const isVoice = agentId.trim() === VOICE_AGENT;

  async function send(form: "image_url" | "text-only") {
    setBusy(true);
    const started = performance.now();
    let content: AgentContent = text.trim();
    let name = "Text only (no photo)";
    if (form === "image_url") {
      const img = file ? await photoDataUrl(file, side) : undefined;
      if (!img) {
        setSteps((all) => [{ name: "Photo", ms: 0, ok: false, body: file ? "The browser could not read this image." : "Choose a photo first." }, ...all]);
        setBusy(false);
        return;
      }
      content = [{ type: "text", text: text.trim() }, { type: "image_url", image_url: { url: img.url } }];
      name = `Photo ${img.width}×${img.height}, ${Math.round(img.bytes / 1024)} KB JPEG (image_url part)`;
    }
    try {
      const r = await askAgent(agentId.trim(), content, 60_000);
      const answer = replyText(r.body);
      const ok = r.status > 0 && r.status < 400;
      let check = typeof answer === "string" ? `${answer.length} characters` : "no answer text";
      if (typeof answer === "string") {
        try {
          const o = JSON.parse(answer.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "")) as Record<string, unknown>;
          check = isVoice ? `notes: ${String(o.notes ?? "")}` : `title: ${String(o.title ?? "")} · trade ${String(o.tradeCode ?? "")} · ${String(o.priority ?? "")}${o.safety ? " · SAFETY" : ""}`;
        } catch {
          check = "answer is NOT JSON";
        }
      }
      setSteps((all) => [{ name, status: r.status, ms: Math.round(performance.now() - started), ok, body: r.body, check }, ...all]);
    } catch (error) {
      setSteps((all) => [{ name, ms: Math.round(performance.now() - started), ok: false, body: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }, ...all]);
    }
    setBusy(false);
  }

  return (
    <section className="page">
      <PageHeader title="Photo to punch item spike" subtitle={`Dev only. API ${blocksConfig.apiUrl}. Nothing is saved.`} />
      <div className="panel" style={{ display: "grid", gap: 12, marginBottom: 12 }}>
        <label>Photo<input type="file" accept="image/*" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
        <label>Longest side (px)<input type="number" min={256} max={2048} step={128} value={side} onChange={(e) => setSide(Number(e.target.value) || 1024)} /></label>
      </div>
      <PhotoAttachments file={file} side={side} />
      <PhotoDirectQuery file={file} side={side} />
      <div className="panel" style={{ display: "grid", gap: 12 }}>
        <strong>Route 1: agent chat completions (refused images on 9 Dec)</strong>
        <label>Agent id<input value={agentId} onChange={(e) => setAgentId(e.target.value)} /></label>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <ActionButton onClick={() => { setAgentId(VOICE_AGENT); setText(VOICE_MESSAGE); }}>Use the voice agent (image check)</ActionButton>
          <ActionButton onClick={() => setText(PUNCH_MESSAGE)}>Use the punch message</ActionButton>
        </div>
        <label>Text sent with the photo<textarea rows={10} value={text} onChange={(e) => setText(e.target.value)} /></label>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <ActionButton disabled={busy || !file} onClick={() => send("image_url")}>{busy ? "Asking…" : "Send with photo"}</ActionButton>
          <ActionButton disabled={busy} onClick={() => send("text-only")}>Send text only (control)</ActionButton>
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
