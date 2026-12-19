// Task pieces shared by the Tasks page and the minutes page (docs/R2_MEETINGS_PLAN.md): the status
// badge, the due date with its "late" mark, the dialog that shows one task with what its reader may
// do (mark done with a note, reopen, change, remove), and the form for a new or changed task.
import { useState } from "react";
import { Check, Pencil, RotateCcw, Trash2 } from "lucide-react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import { Badge, Button, Dialog, Field, KeyValue, Note, PersonChip, Select, fmt } from "../../shared/m/ui";
import type { ToastTone } from "../../shared/m/ui";
import { DatePicker } from "../../shared/m/DatePicker";
import { fmtDate } from "../projects/ProjectsPage";
import { refusalText, useTaskAction } from "./meetingsApi";
import type { MeetingPerson, Notified, TaskRow } from "./meetingsApi";

type Toast = (text: string, tone?: ToastTone) => void;
type T = ReturnType<typeof useT>["t"];

export function TaskStatus({ task }: { task: TaskRow }) {
  const { t } = useT();
  if (task.status === "done") return <Badge tone="green">{t("tsk.status.done")}</Badge>;
  return task.late ? <Badge tone="red">{t("tsk.status.late")}</Badge> : <Badge tone="blue">{t("tsk.status.open")}</Badge>;
}

export function DueDate({ task }: { task: TaskRow }) {
  const { t } = useT();
  if (!task.dueDate) return <span className="m-muted">{t("tsk.noDue")}</span>;
  return <span className={task.late ? "m-mt-late" : undefined}>{fmtDate(task.dueDate)}</span>;
}

/** "3 people told on the bell, 2 by email", or the warning when the notices failed. */
export function toldText(t: T, n: Notified | undefined): { text: string; tone?: ToastTone } | undefined {
  if (!n) return undefined;
  if (n.failed.length && !n.bell) return { text: t("mtg.told.failed"), tone: "warn" };
  if (!n.bell) return undefined;
  return { text: fmt(t(n.bell === 1 ? "mtg.told.one" : "mtg.told.many"), { bell: n.bell, email: n.email }) };
}

/** A new task, or a change to an open one (the contractor's team). */
export function TaskForm({ projectId, people, existing, onClose, toast }: { projectId: string; people: MeetingPerson[]; existing?: TaskRow; onClose: () => void; toast: Toast }) {
  const { t } = useT();
  const act = useTaskAction(projectId);
  const [title, setTitle] = useState(existing?.title ?? "");
  const [details, setDetails] = useState(existing?.details ?? "");
  const [assignee, setAssignee] = useState(existing?.assigneeUserId ?? "");
  const [dueDate, setDueDate] = useState(existing?.dueDate ?? "");
  const [clientRequestId] = useState(() => crypto.randomUUID());
  const err = !title.trim() ? t("tsk.err.title") : !assignee ? t("tsk.err.owner") : "";
  const save = () => {
    if (err) return;
    act.mutate(
      { action: "saveTask", taskId: existing?.ItemId, version: existing?.version, clientRequestId: existing ? undefined : clientRequestId, title: title.trim(), details: details.trim(), assigneeUserId: assignee, dueDate },
      {
        onSuccess: (a) => {
          const told = toldText(t, a.notified);
          toast(`${fmt(t(existing ? "tsk.saved" : "tsk.created"), { number: a.task.number })}${told ? ` ${told.text}` : ""}`, told?.tone);
          onClose();
        },
        onError: (e) => toast(refusalText(e, t("common.error")), "warn")
      }
    );
  };
  return (
    <Dialog
      title={existing ? fmt(t("tsk.editTitle"), { number: existing.number }) : t("tsk.new")}
      onClose={onClose}
      footer={<>
        <span className="m-muted m-small" style={{ marginRight: "auto" }}>{err}</span>
        <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
        <Button onClick={save} disabled={!!err || act.isPending} busy={act.isPending}>{existing ? t("common.save") : t("tsk.create")}</Button>
      </>}
    >
      <div className="m-form">
        <Field label={t("tsk.field.title")} wide><input className="m-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t("tsk.titlePlaceholder")} maxLength={200} autoFocus /></Field>
        <Field label={t("tsk.field.owner")} hint={t("tsk.ownerHint")}>
          <Select value={assignee} onChange={setAssignee} placeholder={t("tsk.chooseOwner")} options={people.map((p) => ({ value: p.userId, label: `${p.displayName}${p.companyName ? ` · ${p.companyName}` : ""}` }))} />
        </Field>
        <Field label={t("tsk.field.due")}><DatePicker value={dueDate} onChange={setDueDate} /></Field>
        <Field label={t("tsk.field.details")} wide><textarea className="m-input" rows={3} value={details} onChange={(e) => setDetails(e.target.value)} maxLength={2000} /></Field>
      </div>
    </Dialog>
  );
}

/** One task: what it is, where it came from, and what its reader may do with it. */
export function TaskDialog({ projectId, task, people, onClose, onOpenMeeting, toast }: { projectId: string; task: TaskRow; people: MeetingPerson[]; onClose: () => void; onOpenMeeting?: (meetingId: string) => void; toast: Toast }) {
  const { t } = useT();
  const act = useTaskAction(projectId);
  const [note, setNote] = useState("");
  const [edit, setEdit] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const going = (action: string) => act.isPending && act.variables?.action === action;
  const run = (body: Parameters<typeof act.mutate>[0], text: string, tone?: ToastTone) =>
    act.mutate(body, {
      onSuccess: (a) => {
        const told = toldText(t, a.notified);
        toast(`${text}${told ? ` ${told.text}` : ""}`, told?.tone ?? tone);
        onClose();
      },
      onError: (e) => toast(refusalText(e, t("common.error")), "warn")
    });
  if (edit) return <TaskForm projectId={projectId} people={people} existing={task} onClose={onClose} toast={toast} />;
  if (confirmRemove) {
    return (
      <Dialog size="sm" title={fmt(t("tsk.removeTitle"), { number: task.number })} onClose={() => setConfirmRemove(false)} footer={<>
        <Button variant="secondary" onClick={() => setConfirmRemove(false)}>{t("common.cancel")}</Button>
        <Button variant="danger" icon={<Trash2 size={14} />} disabled={act.isPending} busy={going("voidTask")} onClick={() => run({ action: "voidTask", taskId: task.ItemId, version: task.version }, fmt(t("tsk.removed"), { number: task.number }), "warn")}>{t("tsk.remove")}</Button>
      </>}>
        <p style={{ margin: 0 }}>{fmt(t("tsk.removeText"), { who: task.assigneeName })}</p>
      </Dialog>
    );
  }
  return (
    <Dialog
      title={<><span className="m-mono">{task.number}</span> {task.title} <TaskStatus task={task} /></>}
      onClose={onClose}
      footer={<>
        {task.can.void ? <Button variant="ghost" icon={<Trash2 size={14} />} onClick={() => setConfirmRemove(true)} disabled={act.isPending}>{t("tsk.remove")}</Button> : null}
        {task.can.edit ? <Button variant="secondary" icon={<Pencil size={14} />} onClick={() => setEdit(true)} disabled={act.isPending}>{t("tsk.change")}</Button> : null}
        <span style={{ marginRight: "auto" }} />
        <Button variant="secondary" onClick={onClose}>{t("common.close")}</Button>
        {task.can.reopen ? <Button variant="secondary" icon={<RotateCcw size={14} />} disabled={act.isPending} busy={going("reopenTask")} onClick={() => run({ action: "reopenTask", taskId: task.ItemId, version: task.version }, fmt(t("tsk.reopened"), { number: task.number }))}>{t("tsk.reopen")}</Button> : null}
        {task.can.complete ? <Button variant="success" icon={<Check size={15} />} disabled={act.isPending} busy={going("completeTask")} onClick={() => run({ action: "completeTask", taskId: task.ItemId, version: task.version, note: note.trim() }, fmt(t("tsk.doneToast"), { number: task.number }))}>{t("tsk.markDone")}</Button> : null}
      </>}
    >
      <div className="m-stack-v">
        <KeyValue items={[
          [t("tsk.field.owner"), <PersonChip key="o" name={task.assigneeName} sub={task.assigneeCompanyName} />],
          [t("tsk.field.due"), <DueDate key="d" task={task} />],
          [t("tsk.field.from"), task.meetingId
            ? (onOpenMeeting ? <button key="m" className="m-link" onClick={() => onOpenMeeting(task.meetingId ?? "")}>{task.meetingNumber}</button> : task.meetingNumber)
            : fmt(t("tsk.fromPerson"), { who: task.createdByName ?? "" })],
          ...(task.status === "done" ? [[t("tsk.field.done"), <span key="x">{fmtDate(task.doneAt ?? undefined)} · {task.doneByName}</span>] as [string, JSX.Element]] : [])
        ]} />
        {task.details ? <p className="m-mt-pre">{task.details}</p> : null}
        {task.status === "done" && task.doneNote ? <Note tone="good">{task.doneNote}</Note> : null}
        {task.can.complete ? (
          <Field label={t("tsk.field.note")} hint={t("tsk.noteHint")} wide><textarea className="m-input" rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} /></Field>
        ) : task.status === "open" ? <p className="m-muted m-small" style={{ margin: 0 }}>{fmt(t("tsk.notYours"), { who: task.assigneeName })}</p> : null}
      </div>
    </Dialog>
  );
}
