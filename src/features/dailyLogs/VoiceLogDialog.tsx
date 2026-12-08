// Speak your daily log: the dialog (8 Dec 2026). Record (or type) the day, then "Here's what I
// understood": every row the agent read, ticked, under the card it goes to, with an "AI draft" badge
// and the lines the agent wasn't sure about. "Add" sends only the ticked rows to the daily-logs
// Function in one call (`applyVoice`), which ADDS them to the log and writes one "added from voice"
// line in its history. Nothing is saved before that. Helpers in ./voiceLog.ts.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { AlertTriangle, CloudSun, HardHat, Keyboard, Loader2, Mic, RotateCcw, ShieldCheck, Sparkles, Square, StickyNote, Truck, UserCheck, Wrench } from "lucide-react";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { Badge, Button, Checkbox, CompanyChip, Dialog, Field, Note, colorFor, fmt } from "../../shared/m/ui";
import { CONDITIONS, DELAY_TYPES, EQUIPMENT_STATUS, SAFETY_TYPES, SITE_CONDITIONS } from "./dailyLogsApi";
import type { CrewCompany, ManpowerRow, RowSectionKey, Weather } from "./dailyLogsApi";
import { MAX_RECORDING_MS, VoiceError, agentMessage, readTranscript, recorderMimeType, transcribe } from "./voiceLog";
import type { VoiceDraft } from "./voiceLog";

type T = (key: TranslationKey) => string;
type AnyRow = Record<string, unknown>;

/** What "Add" sends to the daily-logs Function (`applyVoice`). */
export type VoiceApply = {
  add: Partial<Record<RowSectionKey, AnyRow[]>> & { notes?: string; siteConditions?: string; weatherOverride?: Partial<Weather> };
  crews: { companyId: string; manpower: ManpowerRow[] }[];
  count: number;
};

type Phase = { kind: "ready" } | { kind: "recording"; startedAt: number } | { kind: "working"; step: "transcribe" | "read" } | { kind: "review"; draft: VoiceDraft; transcript: string } | { kind: "error"; text: string };

const ROW_SECTIONS: { key: RowSectionKey; title: TranslationKey; icon: ReactNode }[] = [
  { key: "equipment", title: "dlog.equipment", icon: <Wrench size={15} /> },
  { key: "deliveries", title: "dlog.deliveries", icon: <Truck size={15} /> },
  { key: "visitors", title: "dlog.visitors", icon: <UserCheck size={15} /> },
  { key: "delays", title: "dlog.delays", icon: <AlertTriangle size={15} /> },
  { key: "safety", title: "dlog.safetyTitle", icon: <ShieldCheck size={15} /> }
];

const oneOf = (v: string, options: readonly string[], fallback: string) => (options.includes(v) ? v : fallback);
const orUndef = (n: number | null) => (n === null ? undefined : n);
const clock = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, "0")}`;
const norm = (s: string) => s.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The draft's rows as the log stores them, list values kept to what the Function accepts. */
function rowsOf(draft: VoiceDraft): Record<RowSectionKey, AnyRow[]> {
  return {
    equipment: draft.equipment.map((r) => ({ name: r.name, quantity: orUndef(r.quantity), hoursUsed: orUndef(r.hoursUsed), status: oneOf(r.status, EQUIPMENT_STATUS, "working"), notes: r.notes })),
    deliveries: draft.deliveries.map((r) => ({ ...r })),
    visitors: draft.visitors.map((r) => ({ ...r })),
    delays: draft.delays.map((r) => ({ type: oneOf(r.type, DELAY_TYPES, "other"), description: r.description, durationHours: orUndef(r.durationHours) })),
    safety: draft.safety.map((r) => ({ type: oneOf(r.type, SAFETY_TYPES, "observation"), description: r.description, actionTaken: r.actionTaken }))
  };
}

function weatherOf(draft: VoiceDraft): Partial<Weather> | null {
  const w = draft.weather;
  if (!w.mentioned) return null;
  const condition = CONDITIONS.includes(w.condition as (typeof CONDITIONS)[number]) ? w.condition : undefined;
  if (!condition && !w.summary && w.tempMinC === null && w.tempMaxC === null) return null;
  return { condition, summary: w.summary || undefined, tempMinC: orUndef(w.tempMinC), tempMaxC: orUndef(w.tempMaxC) };
}

export function VoiceLogDialog({ t, date, companies, places, busy, renderRow, onApply, onClose }: {
  t: T;
  date: string;
  /** Companies whose crew the caller may write (the GC's list). */
  companies: CrewCompany[];
  places: { code: string; name: string }[];
  busy: boolean;
  renderRow: (section: RowSectionKey, row: AnyRow) => ReactNode;
  onApply: (apply: VoiceApply) => void;
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<Phase>({ kind: "ready" });
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState("");
  const [now, setNow] = useState(Date.now());
  const [off, setOff] = useState<Set<string>>(new Set());
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const alive = useRef(true);

  // Set on every mount: React's dev mode mounts twice, and the first cleanup must not leave it off.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (recorder.current?.state === "recording") recorder.current.stop();
      stream.current?.getTracks().forEach((x) => x.stop());
    };
  }, []);
  // The recording clock, and the automatic stop after MAX_RECORDING_MS.
  useEffect(() => {
    if (phase.kind !== "recording") return;
    const id = window.setInterval(() => {
      setNow(Date.now());
      if (Date.now() - phase.startedAt >= MAX_RECORDING_MS) recorder.current?.stop();
    }, 500);
    return () => window.clearInterval(id);
  }, [phase]);

  const fail = (e: unknown) => {
    if (!alive.current) return;
    const code = e instanceof VoiceError ? e.code : "failed";
    setPhase({ kind: "error", text: t(code === "credits" ? "dlog.voiceErrCredits" : code === "noSpeech" ? "dlog.voiceErrNoSpeech" : "dlog.voiceErrFailed") });
  };

  async function read(transcript: string) {
    setPhase({ kind: "working", step: "read" });
    try {
      const draft = await readTranscript(agentMessage(date, companies.map((c) => c.companyName), places, transcript));
      if (!alive.current) return;
      setOff(new Set(draft.crews.map((c, i) => (matchCompany(c.companyName) ? "" : `crew:${i}`)).filter(Boolean)));
      setPhase({ kind: "review", draft, transcript });
    } catch (e) {
      fail(e);
    }
  }

  async function start() {
    const mimeType = recorderMimeType();
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setPhase({ kind: "error", text: t("dlog.voiceErrNoMic") });
      return;
    }
    let s: MediaStream;
    try {
      s = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setPhase({ kind: "error", text: t("dlog.voiceErrMic") });
      return;
    }
    stream.current = s;
    const r = new MediaRecorder(s, mimeType ? { mimeType } : undefined);
    const chunks: Blob[] = [];
    r.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    r.onstop = async () => {
      s.getTracks().forEach((x) => x.stop());
      if (!alive.current) return;
      setPhase({ kind: "working", step: "transcribe" });
      try {
        const text = await transcribe(new Blob(chunks, { type: r.mimeType || mimeType || "audio/webm" }));
        await read(text);
      } catch (e) {
        fail(e);
      }
    };
    recorder.current = r;
    r.start(1000);
    const at = Date.now();
    setNow(at);
    setPhase({ kind: "recording", startedAt: at });
  }

  function matchCompany(name: string): CrewCompany | undefined {
    const n = norm(name);
    return n ? companies.find((c) => norm(c.companyName) === n) : undefined;
  }

  const review = phase.kind === "review" ? phase : null;
  const rows = review ? rowsOf(review.draft) : null;
  const weather = review ? weatherOf(review.draft) : null;
  const site = review && SITE_CONDITIONS.includes(review.draft.siteConditions as (typeof SITE_CONDITIONS)[number]) ? review.draft.siteConditions : "";
  const keep = (key: string) => !off.has(key);
  const toggle = (key: string, on: boolean) => setOff((s) => { const n = new Set(s); if (on) n.delete(key); else n.add(key); return n; });

  function build(): VoiceApply | null {
    if (!review || !rows) return null;
    const add: VoiceApply["add"] = {};
    let count = 0;
    for (const { key } of ROW_SECTIONS) {
      const kept = rows[key].filter((_, i) => keep(`${key}:${i}`));
      if (kept.length) add[key] = kept;
      count += kept.length;
    }
    if (review.draft.notes && keep("notes")) { add.notes = review.draft.notes; count += 1; }
    if (site && keep("site")) { add.siteConditions = site; count += 1; }
    if (weather && keep("weather")) { add.weatherOverride = weather; count += 1; }
    const byCompany = new Map<string, ManpowerRow[]>();
    review.draft.crews.forEach((c, i) => {
      const co = matchCompany(c.companyName);
      if (!co || !keep(`crew:${i}`)) return;
      const row: ManpowerRow = { trade: c.trade, headcount: c.headcount, hours: orUndef(c.hours), workDone: c.workDone, location: c.location, placeCode: places.some((p) => p.code === c.placeCode) ? c.placeCode : undefined };
      byCompany.set(co.companyId, [...(byCompany.get(co.companyId) ?? []), row]);
      count += 1;
    });
    return { add, crews: [...byCompany].map(([companyId, manpower]) => ({ companyId, manpower })), count };
  }
  const apply = build();
  const found = review ? review.draft.crews.length + ROW_SECTIONS.reduce((n, s) => n + (rows?.[s.key].length ?? 0), 0) + (review.draft.notes ? 1 : 0) + (site ? 1 : 0) + (weather ? 1 : 0) : 0;

  const footer = review ? (
    <>
      <Button variant="ghost" icon={<RotateCcw size={15} />} disabled={busy} onClick={() => { setOff(new Set()); setPhase({ kind: "ready" }); }}>{t("dlog.voiceAgain")}</Button>
      <span style={{ marginRight: "auto" }} />
      <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
      <Button disabled={busy || !apply?.count} icon={busy ? <Loader2 className="spin" size={15} /> : undefined} onClick={() => apply && onApply(apply)}>
        {fmt(t("dlog.voiceAdd"), { count: apply?.count ?? 0 })}
      </Button>
    </>
  ) : <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>;

  return (
    <Dialog size="lg" onClose={onClose} footer={footer}
      title={<><Mic size={18} /> {review ? t("dlog.voiceUnderstood") : t("dlog.voiceTitle")} {review ? <Badge tone="purple"><Sparkles size={11} />{t("dlog.voiceAiDraft")}</Badge> : null}</>}>
      {phase.kind === "ready" ? (
        <div className="m-voice-start">
          <p className="m-muted" style={{ marginTop: 0 }}>{t("dlog.voiceIntro")}</p>
          {typing ? (
            <form onSubmit={(e) => { e.preventDefault(); if (typed.trim()) void read(typed); }}>
              <Field label={t("dlog.voiceTyped")} wide>
                <textarea className="m-input" rows={7} value={typed} maxLength={8000} autoFocus onChange={(e) => setTyped(e.target.value)} />
              </Field>
              <div className="m-row" style={{ marginTop: 10 }}>
                <Button type="submit" disabled={!typed.trim()} icon={<Sparkles size={15} />}>{t("dlog.voiceRead")}</Button>
                <Button variant="ghost" icon={<Mic size={15} />} onClick={() => setTyping(false)}>{t("dlog.voiceSpeakInstead")}</Button>
              </div>
            </form>
          ) : (
            <div className="m-voice-mic">
              <button type="button" className="m-voice-btn" onClick={() => void start()} aria-label={t("dlog.voiceStart")}><Mic size={34} /></button>
              <strong>{t("dlog.voiceStart")}</strong>
              <span className="m-small m-muted">{t("dlog.voiceTips")}</span>
              <Button small variant="ghost" icon={<Keyboard size={14} />} onClick={() => setTyping(true)}>{t("dlog.voiceTypeInstead")}</Button>
            </div>
          )}
        </div>
      ) : null}

      {phase.kind === "recording" ? (
        <div className="m-voice-mic">
          <button type="button" className="m-voice-btn m-voice-live" onClick={() => recorder.current?.stop()} aria-label={t("dlog.voiceStop")}><Square size={26} /></button>
          <strong>{fmt(t("dlog.voiceRecording"), { time: clock(now - phase.startedAt) })}</strong>
          <span className="m-small m-muted">{t("dlog.voiceStopHint")}</span>
        </div>
      ) : null}

      {phase.kind === "working" ? (
        <div className="m-voice-mic">
          <Loader2 className="spin" size={34} />
          <strong>{t(phase.step === "transcribe" ? "dlog.voiceTranscribing" : "dlog.voiceThinking")}</strong>
          <span className="m-small m-muted">{t("dlog.voiceSlow")}</span>
        </div>
      ) : null}

      {phase.kind === "error" ? (
        <>
          <Note tone="warn">{phase.text}</Note>
          <div className="m-row" style={{ marginTop: 12 }}>
            <Button icon={<RotateCcw size={15} />} onClick={() => setPhase({ kind: "ready" })}>{t("dlog.voiceAgain")}</Button>
          </div>
        </>
      ) : null}

      {review && rows ? (
        <div className="m-voice-review">
          <p className="m-small m-muted" style={{ margin: 0 }}>{t("dlog.voiceReviewHint")}</p>
          {review.draft.unclear.length ? (
            <Note tone="warn">
              <strong>{t("dlog.voiceCheck")}</strong>
              <ul className="m-voice-unclear">{review.draft.unclear.map((u, i) => <li key={i}>{u}</li>)}</ul>
            </Note>
          ) : null}
          {!found ? <Note tone="info">{t("dlog.voiceNothing")}</Note> : null}

          {review.draft.crews.length ? (
            <section>
              <h4><HardHat size={15} /> {t("dlog.manpower")}</h4>
              {review.draft.crews.map((c, i) => {
                const co = matchCompany(c.companyName);
                const place = places.find((p) => p.code === c.placeCode);
                return (
                  <div key={i} className="m-voice-item">
                    {co ? <Checkbox checked={keep(`crew:${i}`)} onChange={(v) => toggle(`crew:${i}`, v)} /> : <span className="m-voice-gap" />}
                    <div className="m-row m-row-wrap" style={{ gap: 10 }}>
                      <CompanyChip name={co?.companyName ?? c.companyName} color={co ? colorFor(co.companyId) : "hsl(var(--ink-3))"} />
                      {c.trade ? <span>{c.trade}</span> : null}
                      <b>{fmt(t(c.headcount === 1 ? "dlog.worker1" : "dlog.workersN"), { count: c.headcount })}</b>
                      {c.hours !== null ? <span>{c.hours} h</span> : null}
                      {c.workDone ? <span>{c.workDone}</span> : null}
                      {place || c.location ? <span className="m-small m-muted">{place ? `${place.code} · ${place.name}` : c.location}</span> : null}
                      {!co ? <span className="m-small m-muted">{t("dlog.voiceNotOnLog")}</span> : null}
                    </div>
                  </div>
                );
              })}
            </section>
          ) : null}

          {ROW_SECTIONS.filter((s) => rows[s.key].length).map((s) => (
            <section key={s.key}>
              <h4>{s.icon} {t(s.title)}</h4>
              {rows[s.key].map((r, i) => (
                <div key={i} className="m-voice-item">
                  <Checkbox checked={keep(`${s.key}:${i}`)} onChange={(v) => toggle(`${s.key}:${i}`, v)} />
                  <div className="m-row m-row-wrap" style={{ gap: 10 }}>{renderRow(s.key, r)}</div>
                </div>
              ))}
            </section>
          ))}

          {site || weather ? (
            <section>
              <h4><CloudSun size={15} /> {t("dlog.weather")}</h4>
              {weather ? (
                <div className="m-voice-item">
                  <Checkbox checked={keep("weather")} onChange={(v) => toggle("weather", v)} />
                  <div className="m-row m-row-wrap" style={{ gap: 10 }}>
                    {weather.condition ? <b>{t(`dlog.cond.${weather.condition}` as TranslationKey)}</b> : null}
                    {weather.tempMinC !== undefined || weather.tempMaxC !== undefined ? <span>{[weather.tempMinC, weather.tempMaxC].filter((x) => x !== undefined).join("–")} °C</span> : null}
                    {weather.summary ? <span>{weather.summary}</span> : null}
                    <span className="m-small m-muted">{t("dlog.voiceWeatherNote")}</span>
                  </div>
                </div>
              ) : null}
              {site ? (
                <div className="m-voice-item">
                  <Checkbox checked={keep("site")} onChange={(v) => toggle("site", v)} />
                  <div className="m-row m-row-wrap" style={{ gap: 10 }}><span>{t("dlog.siteConditions")}:</span><b>{t(`dlog.site.${site}` as TranslationKey)}</b></div>
                </div>
              ) : null}
            </section>
          ) : null}

          {review.draft.notes ? (
            <section>
              <h4><StickyNote size={15} /> {t("dlog.notes")}</h4>
              <div className="m-voice-item">
                <Checkbox checked={keep("notes")} onChange={(v) => toggle("notes", v)} />
                <span style={{ whiteSpace: "pre-wrap" }}>{review.draft.notes}</span>
              </div>
            </section>
          ) : null}

          <details className="m-voice-said">
            <summary>{t("dlog.voiceSaid")}</summary>
            <p>{review.transcript}</p>
          </details>
        </div>
      ) : null}
    </Dialog>
  );
}
