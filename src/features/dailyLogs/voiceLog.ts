// Speak your daily log (8 Dec 2026, docs/ai/DAILY_LOG_VOICE_AGENT.md). The browser records the
// superintendent or PM, Blocks speech-to-text writes it down, and the "Daily log from voice" Blocks
// Agent turns the text into the log's fields (JSON; the schema is set on the agent). Both calls go
// through the app's Blocks client as the signed-in user (the session cookie), so no key is in the
// page. The agent has no tools and sees only the text it is sent. Nothing is saved until the person
// adds the rows they kept (daily-logs Function `applyVoice`).
// Measured on Dev (spike, 8 Dec): speech-to-text ~3 s for 30 s of webm/opus; the agent 6-9 s, and
// about one turn in four fails (Blocks rejects an answer off the schema), hence one quiet retry.
import { blocksClient } from "../../lib/blocks/client";

/** The Blocks Agent "Daily log from voice" (project Construction PM, Dev). */
export const VOICE_AGENT_ID = "5b4c3f25-09ba-4c13-8f6f-27be1b1bd3f4";
/** A recording stops by itself after this long. */
export const MAX_RECORDING_MS = 5 * 60_000;

export type VoiceCrew = { companyName: string; matched: boolean; trade: string; headcount: number; hours: number | null; workDone: string; location: string; placeCode: string };
export type VoiceDraft = {
  crews: VoiceCrew[];
  equipment: { name: string; quantity: number | null; hoursUsed: number | null; status: string; notes: string }[];
  deliveries: { time: string; supplier: string; material: string; quantity: string; deliveryNoteNo: string }[];
  visitors: { name: string; organisation: string; purpose: string; timeIn: string; timeOut: string }[];
  delays: { type: string; description: string; durationHours: number | null }[];
  safety: { type: string; description: string; actionTaken: string }[];
  siteConditions: string;
  weather: { mentioned: boolean; condition: string; tempMinC: number | null; tempMaxC: number | null; summary: string };
  notes: string;
  unclear: string[];
  language: string;
};

export type VoiceErrorCode = "noSpeech" | "credits" | "failed";
export class VoiceError extends Error {
  constructor(readonly code: VoiceErrorCode, detail?: string) {
    super(detail ?? code);
  }
}

// A call that hangs gives up after this long (status 0), so the dialog never spins forever. The
// agent normally answers in 6-9 s; speech-to-text in a few seconds.
const AGENT_TIMEOUT_MS = 40_000;
const STT_TIMEOUT_MS = 60_000;

async function post(path: string, body: unknown, timeoutMs: number, headers?: Record<string, string>): Promise<{ status: number; body: unknown }> {
  const abort = new AbortController();
  const timer = window.setTimeout(() => abort.abort(), timeoutMs);
  try {
    const res = await blocksClient.http.send(path, { method: "POST", body, headers: { Accept: "application/json", ...headers }, signal: abort.signal });
    const text = await res.text();
    try {
      return { status: res.status, body: JSON.parse(text) };
    } catch {
      return { status: res.status, body: text };
    }
  } catch (error) {
    if (abort.signal.aborted) return { status: 0, body: "timed out" };
    throw error;
  } finally {
    window.clearTimeout(timer);
  }
}

/** The recorder's best format for Blocks speech-to-text (webm/opus works; PCM WAV is refused). */
export function recorderMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  return ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"].find((m) => MediaRecorder.isTypeSupported(m));
}

/** Speech to text. */
export async function transcribe(audio: Blob): Promise<string> {
  const form = new FormData();
  const ext = audio.type.includes("ogg") ? "ogg" : audio.type.includes("mp4") ? "m4a" : "webm";
  form.append("audioFile", audio, `daily-log.${ext}`);
  const r = await post("/agents/v4/speech-to-text/transcribe", form, STT_TIMEOUT_MS);
  if (r.status === 402) throw new VoiceError("credits");
  const text = String((r.body as { text?: unknown } | undefined)?.text ?? "").trim();
  if (r.status === 0 || r.status >= 400) throw new VoiceError("failed", `speech-to-text ${r.status || "timed out"}`);
  if (!text) throw new VoiceError("noSpeech");
  return text;
}

/** The message the agent expects: the day, the companies and places to match against, the words. */
export function agentMessage(date: string, companies: string[], places: { code: string; name: string }[], transcript: string): string {
  return [
    `LOG DATE: ${date}`,
    "COMPANIES:",
    ...companies.map((name) => `${name} |`),
    "PLACES:",
    ...places.slice(0, 200).map((p) => `${p.code} | ${p.name}`),
    "TRANSCRIPT:",
    transcript.trim()
  ].join("\n");
}

const list = <X,>(v: unknown): X[] => (Array.isArray(v) ? (v as X[]) : []);
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const numOrNull = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

function parseDraft(content: unknown): VoiceDraft | null {
  if (typeof content !== "string") return null;
  const text = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!o || typeof o !== "object") return null;
  const w = (o.weather ?? {}) as Record<string, unknown>;
  return {
    crews: list<Record<string, unknown>>(o.crews).map((c) => ({
      companyName: str(c.companyName), matched: c.matched === true, trade: str(c.trade), headcount: Math.max(0, Math.round(Number(c.headcount) || 0)),
      hours: numOrNull(c.hours), workDone: str(c.workDone), location: str(c.location), placeCode: str(c.placeCode)
    })),
    equipment: list<Record<string, unknown>>(o.equipment).map((r) => ({ name: str(r.name), quantity: numOrNull(r.quantity), hoursUsed: numOrNull(r.hoursUsed), status: str(r.status) || "working", notes: str(r.notes) })).filter((r) => r.name),
    deliveries: list<Record<string, unknown>>(o.deliveries).map((r) => ({ time: str(r.time), supplier: str(r.supplier), material: str(r.material), quantity: str(r.quantity), deliveryNoteNo: str(r.deliveryNoteNo) })).filter((r) => r.supplier && r.material),
    visitors: list<Record<string, unknown>>(o.visitors).map((r) => ({ name: str(r.name), organisation: str(r.organisation), purpose: str(r.purpose), timeIn: str(r.timeIn), timeOut: str(r.timeOut) })).filter((r) => r.name),
    delays: list<Record<string, unknown>>(o.delays).map((r) => ({ type: str(r.type) || "other", description: str(r.description), durationHours: numOrNull(r.durationHours) })).filter((r) => r.description),
    safety: list<Record<string, unknown>>(o.safety).map((r) => ({ type: str(r.type) || "observation", description: str(r.description), actionTaken: str(r.actionTaken) })).filter((r) => r.description),
    siteConditions: str(o.siteConditions),
    weather: { mentioned: w.mentioned === true, condition: str(w.condition), tempMinC: numOrNull(w.tempMinC), tempMaxC: numOrNull(w.tempMaxC), summary: str(w.summary) },
    notes: str(o.notes),
    unclear: list<unknown>(o.unclear).map(str).filter(Boolean),
    language: str(o.language)
  };
}

/** Asks the agent; one quiet retry, because some turns fail on Blocks' side. */
export async function readTranscript(message: string): Promise<VoiceDraft> {
  let last = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const r = await post("/agents/v4/v1/chat/completions", { model: VOICE_AGENT_ID, messages: [{ role: "user", content: message }], stream: false }, AGENT_TIMEOUT_MS, { "x-blocks-auth-mode": "user" });
    if (r.status === 402) throw new VoiceError("credits");
    if (r.status > 0 && r.status < 400) {
      const content = (r.body as { choices?: { message?: { content?: unknown } }[] } | undefined)?.choices?.[0]?.message?.content;
      const draft = parseDraft(content);
      if (draft) return draft;
      last = "the answer was not the log's JSON";
    } else {
      last = r.status ? `agent ${r.status}` : "agent timed out";
      if (r.status === 400 || r.status === 401 || r.status === 403) break;
    }
  }
  throw new VoiceError("failed", last);
}
