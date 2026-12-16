// The app shell, as in the demo app (mock/src/mock/MockApp.tsx): grouped sidebar filtered by the
// person's role on the current project, top bar with the project switcher, search (R2), the bell
// and the user menu. Hiding a menu item is never the only control: pages and Functions check too.
import { Eye, Menu, PanelLeft, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { LanguageSwitcher } from "./LanguageSwitcher";
import { ThemeSwitcher } from "./ThemeSwitcher";
import { SkNav } from "./ShellSkeleton";
import { BrandMark, BrandWord } from "../../shared/m/Brand";
import { NAV_GROUPS, navItemFor, navItems, visibleModules } from "./navItems";
import { NotificationsMenu } from "./NotificationsMenu";
import { OutboxMenu } from "./OutboxMenu";
import { UserMenu } from "./UserMenu";
import "./Shell.css";
import { useT } from "../../lib/i18n/LocalizationProvider";
import { ProjectSwitcher } from "../../features/projects/ProjectSwitcher";
import { useProjects } from "../../features/projects/projectsApi";
import { useNotifications } from "../../features/notifications/notificationsApi";
import { rfisOnMe, useRfiList } from "../../features/rfis/rfisApi";
import { punchOnMe, usePunchList } from "../../features/punch/punchApi";
import { todayIso } from "../../lib/workdays";
import { useQueryClient } from "@tanstack/react-query";
import { cx } from "../../shared/m/ui";
import { setProjectLocale } from "../../lib/region";

const COLLAPSED_KEY = "buildnexa:sidebar-collapsed";

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "true";
  } catch {
    return false;
  }
}

// Phones: the sidebar is a menu that slides in (Shell.css, 640 px), not a rail.
const PHONE = "(max-width: 640px)";
function usePhone(): boolean {
  const [phone, setPhone] = useState(() => typeof window !== "undefined" && Boolean(window.matchMedia?.(PHONE).matches));
  useEffect(() => {
    const mq = window.matchMedia?.(PHONE);
    if (!mq) return;
    const on = () => setPhone(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return phone;
}

export function AppShell({ activePath, children, onNavigate }: { activePath: string; children: ReactNode; onNavigate: (path: string) => void }) {
  const { t } = useT();
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const phone = usePhone();
  const [menuOpen, setMenuOpen] = useState(false);
  // The phone menu closes when a page opens, and when the screen grows past phone size.
  useEffect(() => setMenuOpen(false), [activePath, phone]);
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenuOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menuOpen]);
  const { roles, myRole, isAdmin, isPlatformAdmin, platformOnly, query, project, myUserId } = useProjects();
  // Dates and money everywhere follow the project's number/date format (Project settings › General).
  useEffect(() => { setProjectLocale(project?.locale); }, [project?.locale]);
  // Due labels on every page count the project's working days (Project settings › Working days).
  const unread = useNotifications().data?.unread ?? 0;
  // RFIs waiting on me in the current project (the same list the RFI page uses, so one call).
  const rfiList = useRfiList(myRole ? project?.ItemId : undefined);
  const rfisMine = rfisOnMe(rfiList.data?.rfis, myUserId, todayIso()).length;
  // A new notification usually means an RFI or a punch item moved: refresh their screens and My items.
  const queryClient = useQueryClient();
  const lastUnread = useRef(unread);
  useEffect(() => {
    if (unread > lastUnread.current) {
      void queryClient.invalidateQueries({ queryKey: ["rfis"] });
      void queryClient.invalidateQueries({ queryKey: ["rfi"] });
      void queryClient.invalidateQueries({ queryKey: ["punch"] });
      void queryClient.invalidateQueries({ queryKey: ["punchItem"] });
    }
    lastUnread.current = unread;
  }, [unread, queryClient]);
  const visible = visibleModules({ projectRole: myRole, isAdmin, isPlatformAdmin, platformOnly });
  // Punch items waiting on me (to fix, or to verify), from the list the punch page uses.
  const punchList = usePunchList(myRole && visible.has("punch") ? project?.ItemId : undefined);
  const punchMine = punchOnMe(punchList.data?.items, myUserId).length;
  // A platform admin outside any company starts in the platform area.
  const startPath = platformOnly ? "/platform" : "/";
  const active = navItemFor(activePath);
  // Wait for roles and projects before saying "no access", so the page does not flash it.
  const ready = Boolean(roles) && !query.isLoading;
  const allowed = !active || !ready || visible.has(active.module);

  useEffect(() => {
    if (ready && platformOnly && activePath === "/") onNavigate("/platform");
  }, [ready, platformOnly, activePath, onNavigate]);

  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_KEY, String(collapsed));
    } catch {
      // private window: the choice lasts until reload
    }
  }, [collapsed]);

  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => { contentRef.current?.scrollTo({ top: 0 }); }, [activePath]);

  // What needs attention, per item (more counts arrive with each module).
  const counts: Partial<Record<string, number>> = { "/inbox": unread || undefined, "/rfis": rfisMine || undefined, "/punch": punchMine || undefined };

  return (
    <div className="m-root">
      {phone && menuOpen ? <div className="m-side-scrim" onClick={() => setMenuOpen(false)} aria-hidden="true" /> : null}
      <aside className={cx("m-side", !phone && collapsed && "m-side-collapsed", phone && menuOpen && "m-side-open")} aria-hidden={phone && !menuOpen ? true : undefined}>
        <a className="m-side-brand" href={startPath} onClick={(e) => { e.preventDefault(); onNavigate(startPath); }} style={{ textDecoration: "none" }}>
          <BrandMark size={26} className="m-logo" />
          <div><BrandWord /><small>{t("app.tagline")}</small></div>
        </a>
        <nav>
          {/* Until roles are known the menu would grow item by item, so show grey rows instead. */}
          {!ready ? <SkNav /> : NAV_GROUPS.map((group) => {
            const items = navItems.filter((item) => item.group === group.key && visible.has(item.module));
            if (items.length === 0) return null;
            return (
              <div key={group.key}>
                <div className="m-side-group">{t(group.labelKey)}</div>
                {items.map((item) => (
                  <a
                    key={item.href}
                    href={item.href}
                    title={item.phase ? `${t(item.labelKey)} · ${t("shell.phaseTitle").replace("{phase}", String(item.phase))}` : t(item.labelKey)}
                    className={cx(item.href === activePath && "m-active", item.phase && "m-side-later")}
                    onClick={(e) => { e.preventDefault(); setMenuOpen(false); onNavigate(item.href); }}
                  >
                    <item.icon size={17} />
                    <span>{t(item.labelKey)}</span>
                    {counts[item.href] ? <em className="m-side-count">{counts[item.href]}</em> : item.phase ? <em className="m-side-phase">R{item.phase}</em> : null}
                  </a>
                ))}
              </div>
            );
          })}
        </nav>
      </aside>
      <div className="m-main">
        <header className="m-top">
          {phone ? (
            <button className="m-icon-btn m-rel" onClick={() => setMenuOpen((v) => !v)} aria-label={t("shell.openMenu")} aria-expanded={menuOpen}>
              <Menu size={20} />
              {rfisMine || punchMine ? <span className="m-menu-dot" /> : null}
            </button>
          ) : (
            <button className="m-icon-btn" onClick={() => setCollapsed((v) => !v)} aria-label={t("shell.toggleSidebar")}><PanelLeft size={18} /></button>
          )}
          {platformOnly ? <strong className="m-top-area">{t("nav.platform")}</strong> : <ProjectSwitcher onNavigate={onNavigate} />}
          {platformOnly ? null : (
            <div className="m-top-search">
              <input className="m-input" placeholder={t("shell.search")} disabled title={t("shell.searchLater")} />
            </div>
          )}
          <div className="m-top-spacer" />
          <LanguageSwitcher />
          <ThemeSwitcher />
          <OutboxMenu />
          <NotificationsMenu onNavigate={onNavigate} />
          <UserMenu onNavigate={onNavigate} />
        </header>
        <div className="m-content" ref={contentRef}>
          <div className="m-content-inner">
            {platformOnly && activePath === "/" ? null
              // The company read failed (Blocks refused it or didn't answer) and nothing is cached: say
              // so, with a retry. Pages would otherwise sit on skeletons and re-ask Blocks on every mount.
              : query.isError && !query.data && !platformOnly ? <LoadFailed onRetry={() => void query.refetch()} />
              : allowed ? children
              // The company read failed (a Blocks hiccup), so the role is unknown: say that, with a
              // retry, instead of "no access", which would blame the person's role.
              : query.isError ? <LoadFailed onRetry={() => void query.refetch()} />
              : <NoAccess home={startPath} onNavigate={onNavigate} />}
          </div>
        </div>
      </div>
    </div>
  );
}

function LoadFailed({ onRetry }: { onRetry: () => void }) {
  const { t } = useT();
  return (
    <div className="m-panel m-empty">
      <RefreshCw size={28} />
      <strong>{t("shell.loadFailed")}</strong>
      <p>{t("shell.loadFailedText")}</p>
      <button className="m-link" onClick={onRetry}>{t("shell.retry")}</button>
    </div>
  );
}

function NoAccess({ home, onNavigate }: { home: string; onNavigate: (path: string) => void }) {
  const { t } = useT();
  return (
    <div className="m-panel m-empty">
      <Eye size={28} />
      <strong>{t("shell.noAccess")}</strong>
      <p>{home === "/" ? t("shell.noAccessText") : t("shell.noAccessPlatformText")}</p>
      <button className="m-link" onClick={() => onNavigate(home)}>{home === "/" ? t("shell.goHome") : t("shell.goPlatform")}</button>
    </div>
  );
}
