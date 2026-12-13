import { Languages } from "lucide-react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "../../shared/ui/dropdown-menu";

// English and German, always offered. Each name is written in its own language.
export function LanguageSwitcher() {
  const { language, languages, setLanguage, t } = useT();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger className="icon-button" aria-label={t("shell.changeLanguage")} title={t("shell.changeLanguage")}>
        <Languages size={18} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[160px]">
        {languages.map((entry) => (
          <DropdownMenuItem key={entry.code} onSelect={() => setLanguage(entry.code)}>
            {entry.name}{entry.code === language ? " \u2713" : ""}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
