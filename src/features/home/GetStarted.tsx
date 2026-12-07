// Empty states that point the way forward instead of a bare "nothing here" (7 Dec 2026, asked for
// after a new company admin landed on "No projects yet" with nothing else to go on):
//   - NoProjectStart: Project home with no project. Someone who may create projects gets a numbered
//     setup list (project, own people, partner companies) and what each module gives the team;
//     everyone else learns how they get onto a project and who their company admins are.
//   - TeamStart: a Directory with nobody but me on the project: who to invite, by role.
//   - StartSteps: the numbered list itself, shared with the "project is still empty" panel on Home.
import { CalendarDays, Check, ClipboardCheck, FileQuestion, FileStack, HardHat, Inbox, Mail, UserPlus } from "lucide-react";
import type { ReactNode } from "react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { PROJECT_ROLES, ROLE_LABEL } from "../../lib/roles";
import type { ProjectRole } from "../../lib/roles";
import { Button, Panel, cx, fmt } from "../../shared/m/ui";
import { useCurrentUser } from "../profile/useCurrentUser";
import { personName, useProjects } from "../projects/projectsApi";
import "./GetStarted.css";

export type StartStep = {
  title: string;
  text: string;
  done?: boolean;
  /** The button that does the step; left out when someone else does it (see `who`). */
  action?: { label: string; onClick: () => void; icon?: ReactNode };
  /** Who does this step when the reader can't, e.g. "Your company admin does this". */
  who?: string;
};

export function StartSteps({ steps }: { steps: StartStep[] }) {
  const { t } = useT();
  return (
    <ol className="m-start-steps">
      {steps.map((s, i) => (
        <li key={s.title} className={cx("m-start-step", s.done && "m-start-done")}>
          <span className="m-start-num" aria-hidden="true">{s.done ? <Check size={14} /> : i + 1}</span>
          <span className="m-start-text">
            <strong>{s.title}</strong>
            <span>{s.text}</span>
          </span>
          <span className="m-start-act">
            {s.done ? <span className="m-start-badge">{t("start.done")}</span>
              : s.action ? <Button small variant={i === steps.findIndex((x) => !x.done) ? "primary" : "secondary"} icon={s.action.icon} onClick={s.action.onClick}>{s.action.label}</Button>
              : s.who ? <span className="m-muted m-small">{s.who}</span> : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

const MODULES: { icon: ReactNode; title: TranslationKey; text: TranslationKey }[] = [
  { icon: <FileStack size={18} />, title: "nav.drawings", text: "start.mod.drawings" },
  { icon: <FileQuestion size={18} />, title: "nav.rfis", text: "start.mod.rfis" },
  { icon: <ClipboardCheck size={18} />, title: "nav.punch", text: "start.mod.punch" },
  { icon: <CalendarDays size={18} />, title: "nav.dailyLogs", text: "start.mod.logs" }
];

/** Project home (and Directory) when the person has no project at all. */
export function NoProjectStart({ onNavigate }: { onNavigate: (path: string) => void }) {
  const { t } = useT();
  const me = useCurrentUser();
  const { ws, myUserId, isAdmin, canCreate, myCompanyName } = useProjects();
  const firstName = (me.data?.data as { firstName?: string } | undefined)?.firstName ?? "";
  const people = ws?.people ?? [];
  const admins = people.filter((p) => p.isCompanyAdmin && p.userId !== myUserId && p.status !== "deactivated");

  if (!canCreate) {
    return (
      <Panel className="m-start">
        <div className="m-start-head">
          <span className="m-start-icon"><HardHat size={22} /></span>
          <div>
            <span className="m-start-kicker">{firstName ? fmt(t("start.kickerName"), { name: firstName }) : t("start.kicker")}</span>
            <h2>{t("start.waitTitle")}</h2>
            <p>{t("start.waitText")}</p>
          </div>
        </div>
        {admins.length ? (
          <div className="m-start-admins">
            <span className="m-start-label">{t("start.yourAdmins")}</span>
            {admins.slice(0, 4).map((a) => (
              <a key={a.ItemId} className="m-start-admin" href={`mailto:${a.email}`}>
                <Mail size={14} /> <strong>{personName(a)}</strong> <span className="m-muted">{a.email}</span>
              </a>
            ))}
          </div>
        ) : null}
        <div className="m-start-foot">
          <Button variant="secondary" icon={<Inbox size={15} />} onClick={() => onNavigate("/inbox")}>{t("nav.inbox")}</Button>
          <Button variant="ghost" onClick={() => onNavigate("/projects")}>{t("nav.projects")}</Button>
        </div>
      </Panel>
    );
  }

  const ownPeople = people.filter((p) => p.userId !== myUserId && (p.companyRelation ?? "self") === "self" && p.status !== "deactivated");
  const partners = (ws?.companies ?? []).filter((c) => c.relation !== "self" && !c.isVoided);
  const adminWho = t("start.adminDoes");
  const steps: StartStep[] = [
    { title: t("start.s1.title"), text: t("start.s1.text"), action: { label: t("prj.new"), onClick: () => onNavigate("/projects?new=1") } },
    {
      title: t("start.s2.title"), text: t("start.s2.text"), done: ownPeople.length > 0,
      action: isAdmin ? { label: t("start.s2.btn"), icon: <UserPlus size={14} />, onClick: () => onNavigate("/company") } : undefined, who: adminWho
    },
    {
      title: t("start.s3.title"), text: t("start.s3.text"), done: partners.length > 0,
      action: isAdmin ? { label: t("start.s3.btn"), onClick: () => onNavigate("/company") } : undefined, who: adminWho
    }
  ];

  return (
    <div className="m-start-wrap">
      <Panel className="m-start">
        <div className="m-start-head">
          <span className="m-start-icon"><HardHat size={22} /></span>
          <div>
            <span className="m-start-kicker">{firstName ? fmt(t("start.kickerName"), { name: firstName }) : t("start.kicker")}</span>
            <h2>{t("start.title")}</h2>
            <p>{fmt(t("start.text"), { company: myCompanyName || t("start.yourCompany") })}</p>
          </div>
        </div>
        <StartSteps steps={steps} />
      </Panel>
      <div className="m-start-mods">
        <span className="m-start-label">{t("start.modsTitle")}</span>
        <div className="m-start-mod-grid">
          {MODULES.map((m) => (
            <div key={m.title} className="m-start-mod">
              <span className="m-start-mod-icon">{m.icon}</span>
              <strong>{t(m.title)}</strong>
              <span>{t(m.text)}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

const ROLE_TEXT: Record<ProjectRole, TranslationKey> = {
  "project-manager": "start.role.pm",
  superintendent: "start.role.supt",
  "document-controller": "start.role.dc",
  "field-user": "start.role.sub",
  "design-reviewer": "start.role.design",
  "owner-viewer": "start.role.owner"
};

/** The Directory with nobody to list: a project with only me on it, or no project at all. Explains
 *  who goes on a project team, by role, next to the action that gets them there. */
export function TeamStart({ title, text, actions, note }: { title: string; text: string; actions?: ReactNode; note?: string }) {
  const { t } = useT();
  return (
    <Panel className="m-start">
      <div className="m-start-head">
        <span className="m-start-icon"><UserPlus size={22} /></span>
        <div>
          <h2>{title}</h2>
          <p>{text}</p>
        </div>
        {actions ? <div className="m-start-head-acts">{actions}</div> : null}
      </div>
      <span className="m-start-label">{t("start.rolesTitle")}</span>
      <div className="m-start-roles">
        {PROJECT_ROLES.map((r) => (
          <div key={r} className="m-start-role">
            <strong>{t(ROLE_LABEL[r].label)}</strong>
            <span>{t(ROLE_TEXT[r])}</span>
          </div>
        ))}
      </div>
      {note ? <p className="m-muted m-small m-start-note">{note}</p> : null}
    </Panel>
  );
}
