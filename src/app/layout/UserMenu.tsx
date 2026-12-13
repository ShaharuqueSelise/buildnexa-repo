import { LogOut, UserRound } from "lucide-react";
import { useAuth } from "../providers/AuthProvider";
import { useCurrentUser, userDisplayName, userInitials } from "../../features/profile/useCurrentUser";
import { useT } from "../../lib/i18n/LocalizationProvider";
import { ROLE_LABEL, accountRoleLabels, isProjectRole } from "../../lib/roles";
import { useProjects } from "../../features/projects/projectsApi";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "../../shared/ui/dropdown-menu";
import { Sk } from "../../shared/m/Skeleton";

export function UserMenu({ onNavigate }: { onNavigate: (path: string) => void }) {
  const { logout } = useAuth();
  const { t } = useT();
  const me = useCurrentUser();
  const profile = me.data?.data;
  const name = userDisplayName(profile) || (me.isLoading ? null : "Guest");
  const { myCompanyName, myRole, ws, myUserId, isAdmin } = useProjects();
  // "Company Admin, Document Controller · Lotty Gmbh": plain words, never the hidden company tag.
  // The job role is the person's role on the current project; before they are on one, the default
  // role their admin gave them. Only without either does the account role (Staff, Partner) show.
  const defaultRole = ws?.people.find((m) => m.userId === myUserId)?.defaultRole;
  const jobRole = isProjectRole(myRole) ? myRole : isProjectRole(defaultRole) ? defaultRole : undefined;
  // Shown as pills: the job role in blue, Company Admin in grey beside it.
  const pills: { text: string; tone: "role" | "neutral" }[] = jobRole
    ? [...(isAdmin ? [{ text: t(ROLE_LABEL["company-admin"].label), tone: "neutral" as const }] : []), { text: t(ROLE_LABEL[jobRole].label), tone: "role" as const }]
    : accountRoleLabels(profile?.roles, t).map((text) => ({ text, tone: "neutral" as const }));

  function handleLogout() {
    // Login page first, then sign out in the same click (React applies both together): no flash
    // of the app, and no "return to this page" link, which only makes sense when a session expires.
    onNavigate("/login");
    void logout();
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger className="user-menu-trigger" aria-label={t("shell.userMenu")}>
        <span className="avatar avatar-sm">{userInitials(profile)}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[280px]">
        <DropdownMenuLabel className="flex items-center gap-3 font-normal">
          <span className="avatar avatar-lg">{userInitials(profile)}</span>
          <div className="grid gap-0.5 overflow-hidden">
            <strong className="truncate text-sm font-semibold">{name ?? <Sk w={130} h={13} style={{ margin: "3px 0" }} />}</strong>
            {profile?.email ? <small className="truncate text-xs text-[hsl(var(--muted-foreground))]">{profile.email}</small> : null}
            {pills.length ? (
              <div className="user-menu-pills">
                {pills.map((p) => <span key={p.text} className={`pill pill-sm ${p.tone === "role" ? "pill-role" : "pill-neutral"}`}>{p.text}</span>)}
              </div>
            ) : null}
            {myCompanyName ? <small className="truncate text-xs text-[hsl(var(--muted-foreground))]">{myCompanyName}</small> : null}
          </div>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onNavigate("/profile")}>
          <UserRound size={18} /> {t("nav.profile")}
        </DropdownMenuItem>
        <DropdownMenuItem destructive onSelect={handleLogout}>
          <LogOut size={18} /> {t("nav.logout")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
