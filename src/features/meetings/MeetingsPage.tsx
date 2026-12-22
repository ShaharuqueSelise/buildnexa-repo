// Meetings (Release 2, E1; docs/R2_MEETINGS_PLAN.md): the list of minutes, the editor where the
// contractor's team writes a draft (by hand, or from an AI draft of pasted notes) and issues it, and
// the issued minutes with their tasks. Issuing turns every action into a task and tells the people
// by bell and email; issued minutes are a record and aren't edited.
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { ArrowLeft, NotebookPen, Plus, Send, Sparkles, Trash2, X } from "lucide-react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import { Badge, Button, Checkbox, Dialog, Empty, Field, Kpi, Note, PageTitle, Panel, PersonChip, SearchInput, Select, Timeline, Toasts, cx, fmt, useToasts } from "../../shared/m/ui";
import type { ToastTone, Tone } from "../../shared/m/ui";
import { DatePicker } from "../../shared/m/DatePicker";
import { SkeletonPage } from "../../shared/m/Skeleton";
import { uiLocale } from "../../lib/region";
import { useProjects } from "../projects/projectsApi";
import type { ProjectRow } from "../projects/projectsApi";
import { fmtDate } from "../projects/ProjectsPage";
import { MAX_NOTES_CHARS, fromBase64, meetingUploadLinks, meetingsReady, refusalText, toBase64, useDiscardMeeting, useMeeting, useMeetingAction, useMeetingList } from "./meetingsApi";
import { AttachmentList, AttachmentPicker } from "../files/Attachments";
import type { PickedFile } from "../files/Attachments";
import type { MeetingDetail, MeetingList, MeetingPerson, MeetingRow, TaskRow } from "./meetingsApi";
import { AI_NOTES_LIMIT, MinutesError, draftMinutes, minutesAiReady } from "./meetingsAi";
import { DueDate, TaskDialog, TaskStatus, toldText } from "./tasksUi";
import "./MeetingsPage.css";

type Nav = { onNavigate: (path: string) => void; params?: string[]; search?: string };
type Toast = (text: string, tone?: ToastTone) => void;

// Issuing moves from the editor to the issued minutes, which unmounts the editor's toasts; the
// "who was told" message is handed over here and shown by the issued page.
let handOver: { text: string; tone?: ToastTone } | null = null;

const fmtDateTime = (iso?: string) => (iso ? new Date(iso).toLocaleString(uiLocale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");

export function MeetingsPage({ onNavigate, params = [] }: Nav) {
  const { t } = useT();
  const { query, ws, project } = useProjects();
  if (query.isLoading || !ws) {
    if (query.error) return <Note tone="danger">{t("common.error")}: {(query.error as Error).message}</Note>;
    return <SkeletonPage kind="table" label={t("common.loading")} />;
  }
  if (!project) {
    return <div><PageTitle title={t("mtg.title")} /><Panel><Empty icon={<NotebookPen size={26} />} title={t("dir.noProject")}><Button small onClick={() => onNavigate("/projects")}>{t("prj.title")}</Button></Empty></Panel></div>;
  }
  if (!meetingsReady) return <div><PageTitle title={t("mtg.title")} /><Note tone="warn">{t("mtg.notSetUp")}</Note></div>;
  const id = params[0];
  if (id === "new") return <NewMinutes project={project} onNavigate={onNavigate} />;
  return id ? <MeetingPage project={project} id={id} onNavigate={onNavigate} /> : <MeetingLog project={project} onNavigate={onNavigate} />;
}

// ---------- the list ----------
function MeetingLog({ project, onNavigate }: { project: ProjectRow } & Nav) {
  const { t } = useT();
  const list = useMeetingList(project.ItemId);
  const [q, setQ] = useState("");
  if (list.isLoading) return <SkeletonPage kind="table" label={t("common.loading")} />;
  if (list.error || !list.data) return <div><PageTitle title={t("mtg.title")} /><Note tone="danger">{refusalText(list.error, t("common.error"))}</Note></div>;
  const data = list.data;
  const tasksOf = (m: MeetingRow) => data.tasks.filter((x) => x.meetingId === m.ItemId);
  const rows = data.meetings.filter((m) => !q.trim() || `${m.number} ${m.title} ${m.summary} ${m.decisions.join(" ")}`.toLowerCase().includes(q.trim().toLowerCase()));
  const fromMeetings = data.tasks.filter((x) => x.meetingId);
  return (
    <div>
      <PageTitle
        title={t("mtg.title")}
        subtitle={data.can.run ? t("mtg.subtitle.team") : t("mtg.subtitle.own")}
        actions={data.can.run ? <Button icon={<Plus size={15} />} onClick={() => onNavigate("/meetings/new")}>{t("mtg.new")}</Button> : undefined}
      />
      <div className="m-kpis m-mt-kpis">
        <Kpi label={t("mtg.kpi.issued")} value={data.meetings.filter((m) => m.status === "issued").length} hint={t("mtg.kpi.issuedHint")} tone="green" />
        {data.can.run ? <Kpi label={t("mtg.kpi.drafts")} value={data.meetings.filter((m) => m.status === "draft").length} hint={t("mtg.kpi.draftsHint")} tone="amber" /> : null}
        <Kpi label={t("mtg.kpi.openTasks")} value={fromMeetings.filter((x) => x.status === "open").length} hint={t("mtg.kpi.openTasksHint")} tone="blue" onClick={() => onNavigate("/tasks")} />
        <Kpi label={t("mtg.kpi.late")} value={fromMeetings.filter((x) => x.late).length} hint={t("mtg.kpi.lateHint")} tone="red" onClick={() => onNavigate("/tasks")} />
      </div>
      <div className="m-toolbar"><SearchInput value={q} onChange={setQ} placeholder={t("mtg.search")} /></div>
      {data.meetings.length === 0 ? (
        <Panel><Empty icon={<NotebookPen size={28} />} title={t("mtg.empty.title")}>{data.can.run ? t("mtg.empty.team") : t("mtg.empty.own")}</Empty></Panel>
      ) : rows.length === 0 ? (
        <Panel><Empty title={t("mtg.empty.filtered")} /></Panel>
      ) : (
        <div className="m-table-wrap">
          <table className="m-table">
            <thead><tr><th>{t("mtg.col.number")}</th><th>{t("mtg.col.meeting")}</th><th>{t("mtg.col.date")}</th><th>{t("mtg.col.people")}</th><th>{t("mtg.col.status")}</th><th>{t("mtg.col.tasks")}</th></tr></thead>
            <tbody>
              {rows.map((m) => {
                const ts = tasksOf(m);
                const done = ts.filter((x) => x.status === "done").length;
                return (
                  <tr key={m.ItemId} className="m-clickable" onClick={() => onNavigate(`/meetings/${m.ItemId}`)}>
                    <td className="m-mono m-strong">{m.number}</td>
                    <td><div className="m-strong">{m.title}</div><div className="m-muted m-small">{fmt(t("mtg.rowCounts"), { decisions: m.decisions.length, actions: m.actions.length })}{m.location ? ` · ${m.location}` : ""}</div></td>
                    <td>{fmtDate(m.heldOn)}</td>
                    <td>{m.attendees.length}</td>
                    <td><div className="m-row">{m.status === "draft" ? <Badge tone="amber">{t("mtg.status.draft")}</Badge> : <Badge tone="green">{t("mtg.status.issued")}</Badge>}{m.aiDrafted && m.status === "draft" ? <Badge tone="purple">{t("mtg.aiDraft")}</Badge> : null}</div></td>
                    <td>{m.status === "draft" ? <span className="m-muted">—</span> : ts.length ? <span className={ts.some((x) => x.late) ? "m-mt-late" : undefined}>{fmt(t("mtg.tasksDone"), { done, total: ts.length })}</span> : <span className="m-muted">{t("mtg.noTasks")}</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ---------- one meeting: the draft's editor or the issued minutes ----------
function Back({ onNavigate }: { onNavigate: (path: string) => void }) {
  const { t } = useT();
  return <button className="m-mt-back" onClick={() => onNavigate("/meetings")}><ArrowLeft size={14} /> {t("mtg.title")}</button>;
}

function NewMinutes({ project, onNavigate }: { project: ProjectRow } & Nav) {
  const { t } = useT();
  const list = useMeetingList(project.ItemId);
  if (list.isLoading) return <SkeletonPage kind="detail" label={t("common.loading")} />;
  if (list.error || !list.data) return <div><Back onNavigate={onNavigate} /><Note tone="danger">{refusalText(list.error, t("common.error"))}</Note></div>;
  if (!list.data.can.run) return <div><Back onNavigate={onNavigate} /><Panel><Empty title={t("mtg.teamOnly")} /></Panel></div>;
  return <MinutesEditor project={project} list={list.data} onNavigate={onNavigate} />;
}

function MeetingPage({ project, id, onNavigate }: { project: ProjectRow; id: string } & Nav) {
  const { t } = useT();
  const detail = useMeeting(project.ItemId, id);
  const list = useMeetingList(project.ItemId);
  if (detail.isLoading || (list.isLoading && !detail.error)) return <SkeletonPage kind="detail" label={t("common.loading")} />;
  if (detail.error || !detail.data) {
    return <div><Back onNavigate={onNavigate} /><Panel><Empty title={refusalText(detail.error, t("mtg.notFound"))}><Button variant="secondary" onClick={() => onNavigate("/meetings")}>{t("mtg.backToList")}</Button></Empty></Panel></div>;
  }
  const d = detail.data;
  if (d.meeting.can.edit && list.data) return <MinutesEditor key={d.meeting.ItemId} project={project} list={list.data} existing={d.meeting} onNavigate={onNavigate} />;
  return <IssuedMinutes project={project} d={d} people={list.data?.people ?? []} onNavigate={onNavigate} />;
}

// ---------- the editor ----------
type ActionDraft = { key: string; id: string; title: string; details: string; ownerUserId: string; ownerGuess: string; dueDate: string; source: string };
const newKey = () => crypto.randomUUID();
const blankAction = (): ActionDraft => ({ key: newKey(), id: "", title: "", details: "", ownerUserId: "", ownerGuess: "", dueDate: "", source: "" });

/** A list of short lines (decisions, open questions) with add and remove. */
function Lines({ value, onChange, placeholder, addLabel, removeLabel }: { value: string[]; onChange: (v: string[]) => void; placeholder: string; addLabel: string; removeLabel: string }) {
  // A line added by the button gets the cursor; lines already there (a draft, an AI draft) don't.
  const [added, setAdded] = useState(-1);
  return (
    <div className="m-mt-lines">
      {value.map((line, i) => (
        <div key={i} className="m-mt-line">
          <span className="m-mt-line-no">{i + 1}</span>
          <input className="m-input" autoFocus={i === added} value={line} onChange={(e) => onChange(value.map((x, j) => (j === i ? e.target.value : x)))} onKeyDown={(e) => { if (e.key === "Enter" && line.trim() && i === value.length - 1 && value.length < 50) { e.preventDefault(); setAdded(value.length); onChange([...value, ""]); } }} placeholder={placeholder} maxLength={600} />
          <button className="m-icon-btn" aria-label={removeLabel} title={removeLabel} onClick={() => onChange(value.filter((_, j) => j !== i))}><Trash2 size={15} /></button>
        </div>
      ))}
      <div><Button small variant="secondary" icon={<Plus size={13} />} onClick={() => { setAdded(value.length); onChange([...value, ""]); }} disabled={value.length >= 50}>{addLabel}</Button></div>
    </div>
  );
}

function MinutesEditor({ project, list, existing, onNavigate }: { project: ProjectRow; list: MeetingList; existing?: MeetingRow; onNavigate: (path: string) => void }) {
  const { t } = useT();
  const { items: toasts, toast } = useToasts();
  const act = useMeetingAction(project.ItemId);
  const discard = useDiscardMeeting(project.ItemId);
  const people = list.people;
  const [title, setTitle] = useState(existing?.title ?? "");
  const [heldOn, setHeldOn] = useState(existing?.heldOn ?? list.today);
  const [location, setLocation] = useState(existing?.location ?? "");
  const [attendees, setAttendees] = useState<string[]>(() => existing?.attendees.map((a) => a.userId) ?? [list.myUserId]);
  const [guests, setGuests] = useState(existing?.guests ?? "");
  const [notes, setNotes] = useState(() => fromBase64(existing?.notesB64));
  const [summary, setSummary] = useState(existing?.summary ?? "");
  const [decisions, setDecisions] = useState<string[]>(existing?.decisions ?? []);
  const [questions, setQuestions] = useState<string[]>(existing?.openQuestions ?? []);
  const [actions, setActions] = useState<ActionDraft[]>(() => (existing?.actions ?? []).map((a) => ({ key: newKey(), id: a.id, title: a.title, details: a.details, ownerUserId: a.ownerUserId, ownerGuess: "", dueDate: a.dueDate, source: a.source })));
  const [aiDrafted, setAiDrafted] = useState(existing?.aiDrafted ?? false);
  const [files, setFiles] = useState<PickedFile[]>(existing?.attachments ?? []);
  const [uploading, setUploading] = useState(false);
  const uploadLinks = useMemo(() => meetingUploadLinks(project.ItemId), [project.ItemId]);
  const [version, setVersion] = useState(existing?.version);
  const [meetingId, setMeetingId] = useState(existing?.ItemId);
  const [number, setNumber] = useState(existing?.number);
  const [clientRequestId] = useState(() => crypto.randomUUID());
  const [ai, setAi] = useState<{ busy: boolean; part?: string; note?: ReactNode; tone?: "info" | "warn" | "danger" }>({ busy: false });
  const [confirm, setConfirm] = useState<"issue" | "discard" | "replace" | null>(null);
  const [addedAction, setAddedAction] = useState("");

  const personOf = (userId: string) => people.find((p) => p.userId === userId);
  const byCompany = useMemo(() => {
    const groups = new Map<string, MeetingPerson[]>();
    for (const p of people) groups.set(p.companyName || "—", [...(groups.get(p.companyName || "—") ?? []), p]);
    return [...groups.entries()];
  }, [people]);
  const toggle = (userId: string, on: boolean) => setAttendees((a) => (on ? [...new Set([...a, userId])] : a.filter((x) => x !== userId)));
  const setAction = (key: string, patch: Partial<ActionDraft>) => setActions((as) => as.map((a) => (a.key === key ? { ...a, ...patch } : a)));

  const cleanActions = actions.filter((a) => a.title.trim());
  const cleanDecisions = decisions.map((x) => x.trim()).filter(Boolean);
  const cleanQuestions = questions.map((x) => x.trim()).filter(Boolean);
  const noOwner = cleanActions.filter((a) => !a.ownerUserId).length;
  const err = !title.trim() ? t("mtg.err.title") : !heldOn ? t("mtg.err.date") : notes.length > MAX_NOTES_CHARS ? t("mtg.err.notesLong") : "";
  const issueErr = err || (!summary.trim() && !cleanDecisions.length && !cleanActions.length ? t("mtg.err.empty") : noOwner ? fmt(t(noOwner === 1 ? "mtg.err.noOwner1" : "mtg.err.noOwner"), { count: noOwner }) : "");
  const hasMinutes = Boolean(summary.trim() || cleanDecisions.length || cleanActions.length || cleanQuestions.length);

  const body = (issue: boolean) => ({
    action: "save" as const,
    meetingId,
    version,
    clientRequestId: meetingId ? undefined : clientRequestId,
    title: title.trim(),
    heldOn,
    location: location.trim(),
    attendeeUserIds: attendees,
    guests: guests.trim(),
    notesB64: toBase64(notes),
    summary: summary.trim(),
    decisions: cleanDecisions,
    actions: cleanActions.map((a) => ({ id: a.id || undefined, title: a.title.trim(), details: a.details.trim(), ownerUserId: a.ownerUserId, dueDate: a.dueDate, source: a.source })),
    openQuestions: cleanQuestions,
    aiDrafted,
    attachments: files,
    issue
  });
  const save = (issue: boolean) => {
    if (issue ? issueErr : err) return;
    act.mutate(body(issue), {
      onSuccess: (d) => {
        setConfirm(null);
        if (issue) {
          const told = toldText(t, d.notified);
          handOver = { text: `${fmt(t("mtg.issued"), { number: d.meeting.number, tasks: d.tasks.length })}${told ? ` ${told.text}` : ""}`, tone: told?.tone };
          onNavigate(`/meetings/${d.meeting.ItemId}`);
          return;
        }
        toast(fmt(t("mtg.savedDraft"), { number: d.meeting.number }));
        setVersion(d.meeting.version);
        setNumber(d.meeting.number);
        if (d.meeting.attachments) setFiles(d.meeting.attachments);
        if (!meetingId) {
          setMeetingId(d.meeting.ItemId);
          onNavigate(`/meetings/${d.meeting.ItemId}`);
        }
      },
      onError: (e) => { setConfirm(null); toast(refusalText(e, t("common.error")), "warn"); }
    });
  };

  const runAi = async () => {
    setConfirm(null);
    setAi({ busy: true });
    try {
      const d = await draftMinutes(heldOn || list.today, people, notes, (index, of) => setAi({ busy: true, part: of > 1 ? fmt(t("mtg.ai.part"), { index, of }) : undefined }));
      setSummary(d.summary);
      setDecisions(d.decisions);
      setQuestions(d.openQuestions);
      setActions(d.actions.map((a) => ({ key: newKey(), id: "", title: a.title, details: a.details, ownerUserId: a.ownerUserId, ownerGuess: a.ownerUserId ? "" : a.ownerName, dueDate: a.dueDate, source: a.source })));
      if (d.attendeeUserIds.length) setAttendees((a) => [...new Set([...a, ...d.attendeeUserIds])]);
      setAiDrafted(true);
      const missing = d.actions.filter((a) => !a.ownerUserId).length;
      setAi({
        busy: false,
        tone: missing || d.truncated ? "warn" : "info",
        note: <>
          {fmt(t("mtg.ai.done"), { decisions: d.decisions.length, actions: d.actions.length })}
          {missing ? ` ${fmt(t(missing === 1 ? "mtg.ai.noOwner1" : "mtg.ai.noOwner"), { count: missing })}` : ""}
          {d.truncated ? ` ${fmt(t("mtg.ai.truncated"), { limit: AI_NOTES_LIMIT.toLocaleString(uiLocale()) })}` : ""}
        </>
      });
    } catch (error) {
      const code = error instanceof MinutesError ? error.code : "failed";
      setAi({ busy: false, tone: "danger", note: t(code === "credits" ? "mtg.ai.credits" : code === "empty" ? "mtg.ai.empty" : "mtg.ai.failed") });
    }
  };

  const told = useMemo(() => {
    const owners = new Set(cleanActions.map((a) => a.ownerUserId).filter((u) => u && u !== list.myUserId));
    const others = attendees.filter((u) => u !== list.myUserId && !owners.has(u));
    return { owners: owners.size, others: others.length };
  }, [cleanActions, attendees, list.myUserId]);
  const busy = act.isPending || discard.isPending || ai.busy || uploading;

  return (
    <div>
      <div className="m-mt-head">
        <div>
          <Back onNavigate={onNavigate} />
          <h1>{number ? <span className="m-mono">{number}</span> : null} {title.trim() || t("mtg.new")} <Badge tone="amber">{t("mtg.status.draft")}</Badge>{aiDrafted ? <Badge tone="purple">{t("mtg.aiDraft")}</Badge> : null}</h1>
          <div className="m-muted">{t("mtg.draftHint")}</div>
        </div>
        <div className="m-actions">
          {meetingId ? <Button variant="ghost" icon={<Trash2 size={15} />} disabled={busy} onClick={() => setConfirm("discard")}>{t("mtg.discard")}</Button> : null}
          <Button variant="secondary" disabled={!!err || busy} busy={act.isPending && !(act.variables?.action === "save" && act.variables.issue)} title={err || undefined} onClick={() => save(false)}>{t("mtg.saveDraft")}</Button>
          <Button icon={<Send size={15} />} disabled={!!issueErr || busy} title={issueErr || undefined} onClick={() => setConfirm("issue")}>{t("mtg.issue")}</Button>
        </div>
      </div>
      {issueErr ? <div className="m-mt-gap"><Note tone="info">{issueErr}</Note></div> : null}

      <div className="m-grid m-grid-main">
        <div>
          <Panel title={t("mtg.panel.notes")} actions={minutesAiReady ? <Button small variant="secondary" icon={<Sparkles size={14} />} disabled={busy || notes.trim().length < 40} busy={ai.busy} title={notes.trim().length < 40 ? t("mtg.ai.needNotes") : undefined} onClick={() => (hasMinutes ? setConfirm("replace") : void runAi())}>{ai.busy && ai.part ? ai.part : t("mtg.ai.button")}</Button> : undefined}>
            <div className="m-stack-v">
              <textarea className="m-input m-mt-notes" rows={9} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={t("mtg.notesPlaceholder")} />
              <div className="m-row m-mt-between">
                <span className="m-muted m-small">{minutesAiReady ? t("mtg.notesHint.ai") : t("mtg.notesHint.noAi")}</span>
                <span className={cx("m-small", notes.length > MAX_NOTES_CHARS ? "m-mt-late" : "m-muted")}>{notes.length.toLocaleString(uiLocale())} / {MAX_NOTES_CHARS.toLocaleString(uiLocale())}</span>
              </div>
              {ai.note ? <Note tone={ai.tone ?? "info"}>{ai.note}</Note> : null}
            </div>
          </Panel>

          <Panel title={t("mtg.panel.summary")}>
            <textarea className="m-input" rows={4} value={summary} onChange={(e) => setSummary(e.target.value)} placeholder={t("mtg.summaryPlaceholder")} maxLength={4000} />
          </Panel>

          <Panel title={<>{t("mtg.panel.decisions")} <span className="m-muted m-small">{cleanDecisions.length}</span></>}>
            <Lines value={decisions} onChange={setDecisions} placeholder={t("mtg.decisionPlaceholder")} addLabel={t("mtg.addDecision")} removeLabel={t("mtg.removeLine")} />
          </Panel>

          <Panel title={<>{t("mtg.panel.actions")} <span className="m-muted m-small">{cleanActions.length}</span></>} actions={<Button small variant="secondary" icon={<Plus size={13} />} onClick={() => { const a = blankAction(); setAddedAction(a.key); setActions((as) => [...as, a]); }} disabled={actions.length >= 30}>{t("mtg.addAction")}</Button>}>
            {actions.length === 0 ? <p className="m-muted" style={{ margin: 0 }}>{t("mtg.noActions")}</p> : (
              <div className="m-mt-actions">
                {actions.map((a) => (
                  <div key={a.key} className={cx("m-mt-action", a.title.trim() && !a.ownerUserId && "m-mt-action-warn")}>
                    <div className="m-mt-action-row">
                      <input className="m-input" autoFocus={a.key === addedAction} aria-label={t("mtg.action.what")} value={a.title} onChange={(e) => setAction(a.key, { title: e.target.value })} placeholder={t("mtg.action.whatPlaceholder")} maxLength={200} />
                      <Select value={a.ownerUserId} onChange={(v) => setAction(a.key, { ownerUserId: v, ownerGuess: "" })} placeholder={t("mtg.action.owner")} options={people.map((p) => ({ value: p.userId, label: `${p.displayName}${p.companyName ? ` · ${p.companyName}` : ""}` }))} />
                      <DatePicker value={a.dueDate} onChange={(v) => setAction(a.key, { dueDate: v })} aria-label={t("mtg.action.due")} />
                      <button className="m-icon-btn" aria-label={t("mtg.removeLine")} title={t("mtg.removeLine")} onClick={() => setActions((as) => as.filter((x) => x.key !== a.key))}><Trash2 size={15} /></button>
                    </div>
                    {a.title.trim() && !a.ownerUserId ? <div className="m-mt-action-note m-mt-late">{a.ownerGuess ? fmt(t("mtg.action.guess"), { name: a.ownerGuess }) : t("mtg.action.noOwner")}</div> : null}
                    {a.source ? <div className="m-mt-action-note m-muted">{t("mtg.action.from")} “{a.source}”</div> : null}
                  </div>
                ))}
              </div>
            )}
            <p className="m-muted m-small" style={{ margin: "10px 0 0" }}>{t("mtg.actionsHint")}</p>
          </Panel>

          <Panel title={<>{t("mtg.panel.questions")} <span className="m-muted m-small">{cleanQuestions.length}</span></>}>
            <Lines value={questions} onChange={setQuestions} placeholder={t("mtg.questionPlaceholder")} addLabel={t("mtg.addQuestion")} removeLabel={t("mtg.removeLine")} />
          </Panel>

          <Panel title={<>{t("mtg.panel.files")} <span className="m-muted m-small">{files.length}</span></>}>
            <AttachmentPicker projectId={project.ItemId} value={files} onChange={setFiles} requestLinks={uploadLinks} onBusyChange={setUploading} toast={toast} />
            <p className="m-muted m-small" style={{ margin: "10px 0 0" }}>{t("mtg.filesHint")}</p>
          </Panel>
        </div>

        <div>
          <Panel title={t("mtg.panel.meeting")}>
            <div className="m-stack-v">
              <Field label={t("mtg.field.title")} wide><input className="m-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t("mtg.titlePlaceholder")} maxLength={160} /></Field>
              <Field label={t("mtg.field.date")}><DatePicker value={heldOn} onChange={setHeldOn} clearable={false} /></Field>
              <Field label={t("mtg.field.place")}><input className="m-input" value={location} onChange={(e) => setLocation(e.target.value)} placeholder={t("mtg.placePlaceholder")} maxLength={160} /></Field>
            </div>
          </Panel>
          <Panel title={<>{t("mtg.panel.attendees")} <span className="m-muted m-small">{attendees.length}</span></>}>
            <div className="m-stack-v">
              {byCompany.map(([company, ps]) => (
                <div key={company}>
                  <div className="m-field-label" style={{ marginBottom: 6 }}>{company}</div>
                  <div className="m-mt-people">{ps.map((p) => <Checkbox key={p.userId} checked={attendees.includes(p.userId)} onChange={(on) => toggle(p.userId, on)} label={p.displayName} />)}</div>
                </div>
              ))}
              <Field label={t("mtg.field.guests")} hint={t("mtg.guestsHint")} wide><input className="m-input" value={guests} onChange={(e) => setGuests(e.target.value)} maxLength={600} /></Field>
            </div>
          </Panel>
          <Panel title={t("mtg.panel.onIssue")}>
            <ul className="m-mt-list">
              <li>{fmt(t(cleanActions.length === 1 ? "mtg.onIssue.task1" : "mtg.onIssue.tasks"), { count: cleanActions.length })}</li>
              <li>{fmt(t("mtg.onIssue.owners"), { count: told.owners })}</li>
              <li>{fmt(t("mtg.onIssue.others"), { count: told.others })}</li>
              <li>{t("mtg.onIssue.locked")}</li>
            </ul>
          </Panel>
        </div>
      </div>

      {confirm === "issue" ? (
        <Dialog size="sm" title={t("mtg.issueTitle")} onClose={() => setConfirm(null)} footer={<>
          <Button variant="secondary" onClick={() => setConfirm(null)} disabled={act.isPending}>{t("common.cancel")}</Button>
          <Button icon={<Send size={14} />} disabled={act.isPending} busy={act.isPending} onClick={() => save(true)}>{t("mtg.issue")}</Button>
        </>}>
          <div className="m-stack-v">
            <p style={{ margin: 0 }}>{fmt(t("mtg.issueText"), { tasks: cleanActions.length, people: told.owners + told.others })}</p>
            <Note tone="info">{t("mtg.onIssue.locked")}</Note>
          </div>
        </Dialog>
      ) : null}
      {confirm === "replace" ? (
        <Dialog size="sm" title={t("mtg.ai.replaceTitle")} onClose={() => setConfirm(null)} footer={<>
          <Button variant="secondary" onClick={() => setConfirm(null)}>{t("common.cancel")}</Button>
          <Button icon={<Sparkles size={14} />} onClick={() => void runAi()}>{t("mtg.ai.replace")}</Button>
        </>}>
          <p style={{ margin: 0 }}>{t("mtg.ai.replaceText")}</p>
        </Dialog>
      ) : null}
      {confirm === "discard" && meetingId ? (
        <Dialog size="sm" title={fmt(t("mtg.discardTitle"), { number: number ?? "" })} onClose={() => setConfirm(null)} footer={<>
          <Button variant="secondary" onClick={() => setConfirm(null)} disabled={discard.isPending}>{t("common.cancel")}</Button>
          <Button variant="danger" icon={<Trash2 size={14} />} disabled={discard.isPending} busy={discard.isPending} onClick={() => discard.mutate({ meetingId, version: version ?? 0 }, {
            onSuccess: () => onNavigate("/meetings"),
            onError: (e) => { setConfirm(null); toast(refusalText(e, t("common.error")), "warn"); }
          })}>{t("mtg.discard")}</Button>
        </>}>
          <p style={{ margin: 0 }}>{t("mtg.discardText")}</p>
        </Dialog>
      ) : null}
      <Toasts items={toasts} />
    </div>
  );
}

// ---------- issued minutes ----------
function IssuedMinutes({ project, d, people, onNavigate }: { project: ProjectRow; d: MeetingDetail; people: MeetingPerson[]; onNavigate: (path: string) => void }) {
  const { t } = useT();
  const { items: toasts, toast } = useToasts();
  const [openId, setOpenId] = useState("");
  const [showNotes, setShowNotes] = useState(false);
  useEffect(() => {
    if (!handOver) return;
    toast(handOver.text, handOver.tone);
    handOver = null;
  }, [toast]);
  const m = d.meeting;
  const taskOf = (taskId: string): TaskRow | undefined => d.tasks.find((x) => x.ItemId === taskId);
  const open = d.tasks.find((x) => x.ItemId === openId);
  const done = d.tasks.filter((x) => x.status === "done").length;
  const notes = fromBase64(m.notesB64);
  const timeline = d.history.map((h) => ({ who: h.actorName || undefined, when: fmtDateTime(h.at), title: h.summary || h.action, tone: (h.toStatus === "issued" ? "green" : "amber") as Tone }));
  return (
    <div>
      <div className="m-mt-head">
        <div>
          <Back onNavigate={onNavigate} />
          <h1><span className="m-mono">{m.number}</span> {m.title} <Badge tone="green">{t("mtg.status.issued")}</Badge></h1>
          <div className="m-muted">{fmtDate(m.heldOn)}{m.location ? ` · ${m.location}` : ""} · {fmt(t("mtg.issuedBy"), { who: m.issuedByName ?? "", date: fmtDate(m.issuedAt) })}</div>
        </div>
      </div>

      <div className="m-grid m-grid-main">
        <div>
          {m.summary ? <Panel title={t("mtg.panel.summary")}><p className="m-mt-pre">{m.summary}</p></Panel> : null}
          <Panel title={<>{t("mtg.panel.decisions")} <span className="m-muted m-small">{m.decisions.length}</span></>}>
            {m.decisions.length ? <ol className="m-mt-list m-mt-numbered">{m.decisions.map((x, i) => <li key={i}>{x}</li>)}</ol> : <span className="m-muted">{t("mtg.none")}</span>}
          </Panel>
          <Panel title={<>{t("mtg.panel.actions")} <span className="m-muted m-small">{m.actions.length ? fmt(t("mtg.tasksDone"), { done, total: d.tasks.length }) : 0}</span></>} className="m-panel-flush">
            {m.actions.length === 0 ? <div style={{ padding: "14px 16px" }}><span className="m-muted">{t("mtg.none")}</span></div> : (
              <div style={{ overflowX: "auto" }}>
                <table className="m-table">
                  <thead><tr><th>{t("tsk.col.number")}</th><th>{t("tsk.col.task")}</th><th>{t("tsk.field.owner")}</th><th>{t("tsk.field.due")}</th><th>{t("tsk.col.status")}</th></tr></thead>
                  <tbody>
                    {m.actions.map((a) => {
                      const task = taskOf(a.taskId);
                      return (
                        <tr key={a.id} className={cx(task && "m-clickable", task?.status === "done" && "m-mt-done")} onClick={task ? () => setOpenId(task.ItemId) : undefined}>
                          <td className="m-mono m-strong">{a.taskNumber}</td>
                          <td><div className="m-strong">{a.title}</div>{a.details ? <div className="m-muted m-small">{a.details}</div> : null}</td>
                          <td><PersonChip name={task?.assigneeName ?? a.ownerName} /></td>
                          <td>{task ? <DueDate task={task} /> : a.dueDate ? fmtDate(a.dueDate) : <span className="m-muted">{t("tsk.noDue")}</span>}</td>
                          <td>{task ? <div className="m-row"><TaskStatus task={task} />{task.mine && task.status === "open" ? <Badge tone="amber">{t("tsk.yours")}</Badge> : null}</div> : <span className="m-muted m-small">{t("mtg.taskNotYours")}</span>}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
          {m.openQuestions.length ? <Panel title={<>{t("mtg.panel.questions")} <span className="m-muted m-small">{m.openQuestions.length}</span></>}><ul className="m-mt-list">{m.openQuestions.map((x, i) => <li key={i}>{x}</li>)}</ul></Panel> : null}
          {m.attachments?.length ? <Panel title={<>{t("mtg.panel.files")} <span className="m-muted m-small">{m.attachments.length}</span></>}><AttachmentList items={m.attachments} links={d.files} /></Panel> : null}
          {notes ? (
            <Panel title={t("mtg.panel.notes")} actions={<Button small variant="ghost" onClick={() => setShowNotes((v) => !v)}>{showNotes ? t("mtg.hideNotes") : t("mtg.showNotes")}</Button>}>
              {showNotes ? <p className="m-mt-pre m-muted">{notes}</p> : <span className="m-muted m-small">{t("mtg.notesTeamOnly")}</span>}
            </Panel>
          ) : null}
        </div>
        <div>
          <Panel title={<>{t("mtg.panel.attendees")} <span className="m-muted m-small">{m.attendees.length}</span></>}>
            <div className="m-stack-v" style={{ gap: 10 }}>
              {m.attendees.map((a) => <PersonChip key={a.userId} name={a.name} sub={a.companyName} />)}
              {m.attendees.length === 0 ? <span className="m-muted">{t("mtg.none")}</span> : null}
              {m.guests ? <div><div className="m-field-label" style={{ marginBottom: 4 }}>{t("mtg.field.guests")}</div>{m.guests}</div> : null}
            </div>
          </Panel>
          {timeline.length ? <Panel title={t("mtg.panel.history")}><Timeline items={timeline} /></Panel> : null}
        </div>
      </div>

      {open ? <TaskDialog projectId={project.ItemId} task={open} people={people} onClose={() => setOpenId("")} toast={toast as Toast} /> : null}
      <Toasts items={toasts} />
    </div>
  );
}
