import { Check, Monitor, Moon, Sun } from "lucide-react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import { useTheme } from "../../lib/theme";
import type { ThemeChoice } from "../../lib/theme";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "../../shared/ui/dropdown-menu";

// Light paper, dark Blueprint, or the device's own setting. The button shows what is on now; the
// menu shows the three choices with a tick on the one chosen (lib/theme.ts keeps it).
export function ThemeSwitcher() {
  const { t } = useT();
  const { choice, resolved, setTheme } = useTheme();
  const options: { value: ThemeChoice; icon: typeof Sun; label: string }[] = [
    { value: "light", icon: Sun, label: t("shell.themeLight") },
    { value: "dark", icon: Moon, label: t("shell.themeDark") },
    { value: "system", icon: Monitor, label: t("shell.themeSystem") }
  ];
  const Current = resolved === "dark" ? Moon : Sun;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger className="m-icon-btn" aria-label={t("shell.theme")} title={t("shell.theme")} data-testid="theme-switch">
        <Current size={18} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[190px]">
        <DropdownMenuLabel className="m-popover-title">{t("shell.theme")}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {options.map((o) => (
          <DropdownMenuItem key={o.value} role="menuitemradio" aria-checked={o.value === choice} onSelect={() => setTheme(o.value)} data-testid={`theme-${o.value}`}>
            <o.icon size={16} />
            <span className="flex-1">{o.label}</span>
            {o.value === choice ? <Check size={14} aria-hidden="true" /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
