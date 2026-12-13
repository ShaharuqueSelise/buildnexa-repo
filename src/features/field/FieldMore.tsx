// Field app, part 5: the More tab (FieldPage.tsx is the shell). Who I am on this project, switching
// to another project, and the pages the phone app doesn't have itself (inbox, RFIs, photos,
// profile), which open on the full site. Installing as an app (R2) and offline work (R3) come later
// and are not shown.
import { Bell, Camera, Check, ChevronRight, FileQuestion, ListChecks, LogOut, Monitor, UserRound } from "lucide-react";
import type { ReactNode } from "react";
import { useAuth } from "../../app/providers/AuthProvider";
import { ROLE_LABEL, isProjectRole } from "../../lib/roles";
import { Badge, cx } from "../../shared/m/ui";
import { Sk } from "../../shared/m/Skeleton";
import { useCurrentUser, userDisplayName, userInitials } from "../profile/useCurrentUser";
import { setCurrentProject, stageOf, useProjects } from "../projects/projectsApi";
import { useNotifications } from "../notifications/notificationsApi";
import { AppBar } from "./fieldUi";
import type { Ctx } from "./fieldUi";
import { seesInspections } from "./FieldInspections";

export function MoreTab({ ctx }: { ctx: Ctx }) {
  const { t, project, myRole, myCompanyName, onNavigate } = ctx;
  const { logout } = useAuth();
  const me = useCurrentUser();
  const profile = me.data?.data;
  const { projects } = useProjects();
  const unread = useNotifications().data?.unread ?? 0;
  // The current project first, then the others that are still running.
  const others = projects.filter((p) => stageOf(p) !== "archived").sort((a, b) => Number(b.ItemId === project.ItemId) - Number(a.ItemId === project.ItemId));
  const signOut = () => {
    // As the desktop menu: the login page first, then sign out in the same click.
    onNavigate("/login");
    void logout();
  };

  return (
    <>
      <AppBar title={t("fld.tab.more")} />
      <div className="fld-body">
        <div className="fld-card fld-me">
          <span className="avatar avatar-lg">{userInitials(profile)}</span>
          <span className="fld-row-main">
            <b>{userDisplayName(profile) || (me.isLoading ? <Sk w={120} h={13} /> : "—")}</b>
            {profile?.email ? <small>{profile.email}</small> : null}
            <small>{[isProjectRole(myRole) ? t(ROLE_LABEL[myRole].label) : "", myCompanyName].filter(Boolean).join(" · ")}</small>
          </span>
        </div>

        {others.length > 1 ? (
          <>
            <div className="fld-section-head"><h3>{t("fld.projects")}</h3></div>
            <div className="fld-list">
              {others.map((p) => (
                <button key={p.ItemId} type="button" className={cx("fld-row", p.ItemId === project.ItemId && "fld-row-on")}
                  onClick={() => { if (p.ItemId !== project.ItemId) { setCurrentProject(p.ItemId); ctx.setTab("today"); ctx.toast(p.name); } }}>
                  <span className="fld-row-main"><b>{p.name}</b><small>{p.number}{p.address?.city ? ` · ${p.address.city}` : ""}</small></span>
                  {p.ItemId === project.ItemId ? <Check size={18} className="fld-chev fld-good" /> : null}
                </button>
              ))}
            </div>
          </>
        ) : null}

        {seesInspections(myRole) ? (
          <>
            <div className="fld-section-head"><h3>{t("insp.fld.onPhone")}</h3></div>
            <div className="fld-list">
              <Link icon={<ListChecks size={18} />} label={t("insp.title")} onClick={() => ctx.open({ kind: "inspections" })} />
            </div>
          </>
        ) : null}

        <div className="fld-section-head"><h3>{t("fld.onFullSite")}</h3></div>
        <div className="fld-list">
          <Link icon={<Bell size={18} />} label={t("nav.inbox")} badge={unread ? <Badge tone="blue">{unread}</Badge> : null} onClick={() => onNavigate("/inbox")} />
          <Link icon={<FileQuestion size={18} />} label={t("nav.rfis")} onClick={() => onNavigate("/rfis")} />
          <Link icon={<Camera size={18} />} label={t("nav.photos")} onClick={() => onNavigate("/photos")} />
          <Link icon={<UserRound size={18} />} label={t("nav.profile")} onClick={() => onNavigate("/profile")} />
          <Link icon={<Monitor size={18} />} label={t("fld.fullSite")} onClick={() => onNavigate("/")} />
        </div>

        <div className="fld-actions">
          <button type="button" className="fld-big fld-secondary fld-danger" onClick={signOut}><LogOut size={20} /> {t("nav.logout")}</button>
        </div>
      </div>
    </>
  );
}

function Link({ icon, label, badge, onClick }: { icon: ReactNode; label: string; badge?: ReactNode; onClick: () => void }) {
  return (
    <button type="button" className="fld-row fld-link-row" onClick={onClick}>
      <span className="fld-link-icon">{icon}</span>
      <span className="fld-row-main"><b>{label}</b></span>
      {badge}
      <ChevronRight size={18} className="fld-chev" />
    </button>
  );
}
