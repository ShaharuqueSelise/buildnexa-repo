// Tasks (Release 2, E1; docs/R2_MEETINGS_PLAN.md): everything a person owes on the project, from
// meeting minutes or created on its own. The contractor's team sees every task and creates them;
// everyone else sees their own and their company's. Opening a task shows where it came from and
// lets its owner mark it done. A link from a notice (/tasks?task=<id>) opens that task.
import { useEffect, useState } from "react";
import { ListTodo, Plus, X } from "lucide-react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import { Badge, Button, Empty, Kpi, Note, PageTitle, Panel, PersonChip, SearchInput, Segmented, Select, Toasts, cx, useToasts } from "../../shared/m/ui";
import { SkeletonPage } from "../../shared/m/Skeleton";
import { useProjects } from "../projects/projectsApi";
import type { ProjectRow } from "../projects/projectsApi";
import { meetingsReady, refusalText, useMeetingList } from "./meetingsApi";
import { DueDate, TaskDialog, TaskForm, TaskStatus } from "./tasksUi";
import "./MeetingsPage.css";

type Nav = { onNavigate: (path: string) => void; params?: string[]; search?: string };
type Scope = "mine" | "all";
type Show = "open" | "late" | "done" | "";

export function TasksPage({ onNavigate, search }: Nav) {
  const { t } = useT();
  const { query, ws, project } = useProjects();
  if (query.isLoading || !ws) {
    if (query.error) return <Note tone="danger">{t("common.error")}: {(query.error as Error).message}</Note>;
    return <SkeletonPage kind="table" label={t("common.loading")} />;
  }
  if (!project) {
    return <div><PageTitle title={t("tsk.title")} /><Panel><Empty icon={<ListTodo size={26} />} title={t("dir.noProject")}><Button small onClick={() => onNavigate("/projects")}>{t("prj.title")}</Button></Empty></Panel></div>;
  }
  if (!meetingsReady) return <div><PageTitle title={t("tsk.title")} /><Note tone="warn">{t("mtg.notSetUp")}</Note></div>;
  return <TaskLog project={project} onNavigate={onNavigate} search={search} />;
}

function TaskLog({ project, onNavigate, search }: { project: ProjectRow } & Nav) {
  const { t } = useT();
  const { items: toasts, toast } = useToasts();
  const list = useMeetingList(project.ItemId);
  const [q, setQ] = useState("");
  const [scope, setScope] = useState<Scope>("mine");
  const [show, setShow] = useState<Show>("open");
  const [owner, setOwner] = useState("");
  const [openId, setOpenId] = useState(() => new URLSearchParams(search).get("task") ?? "");
  const [showNew, setShowNew] = useState(false);

  // A link from a notice: open that task, whatever the filters say.
  useEffect(() => {
    const id = new URLSearchParams(search).get("task");
    if (id) setOpenId(id);
  }, [search]);

  if (list.isLoading) return <SkeletonPage kind="table" label={t("common.loading")} />;
  if (list.error || !list.data) return <div><PageTitle title={t("tsk.title")} /><Note tone="danger">{refusalText(list.error, t("common.error"))}</Note></div>;
  const data = list.data;
  const tasks = data.tasks;
  const seeAll = data.can.seeAllTasks;
  const inScope = tasks.filter((x) => scope === "all" || x.mine);
  const count = (pick: (x: (typeof tasks)[number]) => boolean) => inScope.filter(pick).length;
  const rows = inScope
    .filter((x) => (show === "open" ? x.status === "open" : show === "late" ? x.late : show === "done" ? x.status === "done" : true))
    .filter((x) => !owner || x.assigneeUserId === owner)
    .filter((x) => !q.trim() || `${x.number} ${x.title} ${x.assigneeName} ${x.meetingNumber ?? ""}`.toLowerCase().includes(q.trim().toLowerCase()));
  const open = tasks.find((x) => x.ItemId === openId);
  const owners = [...new Map(tasks.map((x) => [x.assigneeUserId, x.assigneeName])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const closeTask = () => {
    setOpenId("");
    if (new URLSearchParams(search).get("task")) onNavigate("/tasks");
  };

  return (
    <div>
      <PageTitle
        title={t("tsk.title")}
        subtitle={seeAll ? t("tsk.subtitle.team") : t("tsk.subtitle.own")}
        actions={data.can.createTask ? <Button icon={<Plus size={15} />} onClick={() => setShowNew(true)}>{t("tsk.new")}</Button> : undefined}
      />

      <div className="m-kpis m-mt-kpis">
        <Kpi label={t("tsk.kpi.open")} value={count((x) => x.status === "open")} hint={t(scope === "mine" ? "tsk.kpi.mineHint" : "tsk.kpi.allHint")} tone="blue" onClick={() => setShow("open")} />
        <Kpi label={t("tsk.kpi.late")} value={count((x) => x.late)} hint={t("tsk.kpi.lateHint")} tone="red" onClick={() => setShow("late")} />
        <Kpi label={t("tsk.kpi.done")} value={count((x) => x.status === "done")} hint={t("tsk.kpi.doneHint")} tone="green" onClick={() => setShow("done")} />
        <Kpi label={t("tsk.kpi.fromMeetings")} value={count((x) => Boolean(x.meetingId))} hint={t("tsk.kpi.fromMeetingsHint")} onClick={() => onNavigate("/meetings")} />
      </div>

      <div className="m-toolbar">
        <SearchInput value={q} onChange={setQ} placeholder={t("tsk.search")} />
        <Segmented options={[{ key: "mine", label: t("tsk.scope.mine") }, { key: "all", label: seeAll ? t("tsk.scope.all") : t("tsk.scope.company") }]} value={scope} onChange={setScope} />
        <Select value={show} onChange={(v) => setShow(v as Show)} placeholder={t("tsk.filter.any")} options={[{ value: "open", label: t("tsk.status.open") }, { value: "late", label: t("tsk.status.late") }, { value: "done", label: t("tsk.status.done") }]} />
        {scope === "all" && owners.length > 1 ? <Select value={owner} onChange={setOwner} placeholder={t("tsk.filter.anyOwner")} options={owners.map(([value, label]) => ({ value, label }))} /> : null}
        {q || owner || show !== "open" ? <Button small variant="ghost" icon={<X size={14} />} onClick={() => { setQ(""); setOwner(""); setShow("open"); }}>{t("co.filter.clear")}</Button> : null}
      </div>

      {tasks.length === 0 ? (
        <Panel><Empty icon={<ListTodo size={28} />} title={t("tsk.empty.title")}>{data.can.createTask ? t("tsk.empty.team") : t("tsk.empty.own")}</Empty></Panel>
      ) : rows.length === 0 ? (
        <Panel><Empty title={scope === "mine" && show === "open" ? t("tsk.empty.nothingOpen") : t("tsk.empty.filtered")}>{scope === "mine" && inScope.length < tasks.length ? <Button small variant="secondary" onClick={() => setScope("all")}>{seeAll ? t("tsk.scope.all") : t("tsk.scope.company")}</Button> : null}</Empty></Panel>
      ) : (
        <div className="m-table-wrap">
          <table className="m-table">
            <thead><tr><th>{t("tsk.col.number")}</th><th>{t("tsk.col.task")}</th><th>{t("tsk.field.owner")}</th><th>{t("tsk.field.due")}</th><th>{t("tsk.col.status")}</th><th>{t("tsk.field.from")}</th></tr></thead>
            <tbody>
              {rows.map((x) => (
                <tr key={x.ItemId} className={cx("m-clickable", x.status === "done" && "m-mt-done")} onClick={() => setOpenId(x.ItemId)}>
                  <td className="m-mono m-strong">{x.number}</td>
                  <td><div className="m-strong">{x.title}</div>{x.details ? <div className="m-muted m-small m-mt-clip">{x.details}</div> : null}</td>
                  <td><PersonChip name={x.assigneeName} sub={x.assigneeCompanyName} /></td>
                  <td><DueDate task={x} /></td>
                  <td><div className="m-row"><TaskStatus task={x} />{x.mine && x.status === "open" ? <Badge tone="amber">{t("tsk.yours")}</Badge> : null}</div></td>
                  <td>{x.meetingId ? <button className="m-link m-mono" style={{ whiteSpace: "nowrap" }} onClick={(e) => { e.stopPropagation(); onNavigate(`/meetings/${x.meetingId}`); }}>{x.meetingNumber}</button> : <span className="m-muted">{x.createdByName}</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {openId && !open && !list.isFetching ? <Note tone="warn">{t("tsk.gone")}</Note> : null}
      {open ? <TaskDialog projectId={project.ItemId} task={open} people={data.people} onClose={closeTask} onOpenMeeting={(id) => onNavigate(`/meetings/${id}`)} toast={toast} /> : null}
      {showNew ? <TaskForm projectId={project.ItemId} people={data.people} onClose={() => setShowNew(false)} toast={toast} /> : null}
      <Toasts items={toasts} />
    </div>
  );
}
