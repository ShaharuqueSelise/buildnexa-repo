import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { setUiLanguage } from "../region";
import { defaultDictionary } from "./dictionary";
import type { TranslationKey } from "./dictionary";
import { germanDictionary } from "./dictionary.de";

// Buildnexa speaks English and German, and both dictionaries ship with the app.
// The Blocks Localization service is not used for the UI: its project lists other
// languages (Bengali) and never held the app's texts, so every screen fell back
// to English whatever language was picked.
export type LanguageCode = "en" | "de";
export type LocalizationLanguage = { code: LanguageCode; isDefault: boolean; name: string };

export const SUPPORTED_LANGUAGES: LocalizationLanguage[] = [
  { code: "en", isDefault: true, name: "English" },
  { code: "de", isDefault: false, name: "Deutsch" }
];

const DICTIONARIES: Record<LanguageCode, Record<TranslationKey, string>> = {
  en: defaultDictionary,
  de: germanDictionary
};

type LocalizationValue = {
  language: LanguageCode;
  languages: LocalizationLanguage[];
  setLanguage: (language: string) => void;
  t: (key: TranslationKey, fallback?: string) => string;
};

const LocalizationContext = createContext<LocalizationValue | undefined>(undefined);
const LANGUAGE_KEY = "blocks-app:language";

/** Maps any stored or browser value ("de-DE", "en-US", "bn-BD", "") to a supported language. */
export function toSupportedLanguage(raw: string | null | undefined): LanguageCode | undefined {
  const base = (raw ?? "").trim().toLowerCase().split(/[-_]/)[0];
  return base === "de" || base === "en" ? base : undefined;
}

function readStoredLanguage(): string | null {
  try { return localStorage.getItem(LANGUAGE_KEY); } catch { return null; }
}

function startLanguage(): LanguageCode {
  const stored = toSupportedLanguage(readStoredLanguage());
  if (stored) return stored;
  const browser = typeof navigator === "undefined" ? [] : navigator.languages ?? [navigator.language];
  for (const entry of browser) {
    const match = toSupportedLanguage(entry);
    if (match) return match;
  }
  return "en";
}

export function LocalizationProvider({ children }: { children: ReactNode }) {
  const [language, setLanguageState] = useState<LanguageCode>(startLanguage);

  // Dates, numbers and country names follow the UI language. Set it before the
  // children render (not in an effect), or the first render after a switch
  // still formats in the old language and nothing re-renders afterwards.
  setUiLanguage(language);
  useEffect(() => { document.documentElement.lang = language; }, [language]);

  function setLanguage(next: string) {
    const code = toSupportedLanguage(next) ?? "en";
    try { localStorage.setItem(LANGUAGE_KEY, code); } catch { /* private window: keep it for this visit */ }
    setLanguageState(code);
  }

  const value = useMemo<LocalizationValue>(() => {
    const dictionary = DICTIONARIES[language];
    return {
      language,
      languages: SUPPORTED_LANGUAGES,
      setLanguage,
      t: (key, fallback) => dictionary[key] || defaultDictionary[key] || fallback || key
    };
  }, [language]);

  return <LocalizationContext.Provider value={value}>{children}</LocalizationContext.Provider>;
}

export function useT() {
  const context = useContext(LocalizationContext);
  if (!context) throw new Error("useT must be used within LocalizationProvider");
  return context;
}
