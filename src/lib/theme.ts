// Light paper, dark "Blueprint" (the same drawing set on ink paper), or whatever the device uses.
// The choice lives in localStorage; index.html applies it before the first paint so a dark page
// never flashes light, and this module keeps <html data-theme> in step afterwards (the switch in
// the top bar, a change of the device setting, or the same choice made in another tab).
import { useSyncExternalStore } from "react";

export type ThemeChoice = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";
export const THEME_KEY = "buildnexa:theme";
const DARK_MQ = "(prefers-color-scheme: dark)";
// The browser chrome colour on phones: paper (44 35% 94%) and Blueprint paper (215 45% 9%).
const CHROME = { light: "#f5f2ea", dark: "#0d1521" } as const;

type ThemeState = { choice: ThemeChoice; resolved: ResolvedTheme };

export function readChoice(): ThemeChoice {
  try {
    const raw = localStorage.getItem(THEME_KEY);
    return raw === "light" || raw === "dark" ? raw : "system";
  } catch {
    return "system";
  }
}

export function resolveTheme(choice: ThemeChoice): ResolvedTheme {
  if (choice !== "system") return choice;
  return typeof window !== "undefined" && window.matchMedia?.(DARK_MQ).matches ? "dark" : "light";
}

/** Puts the resolved theme on <html> (data-theme, used by every stylesheet) and the phone chrome colour. */
export function applyTheme(choice: ThemeChoice = readChoice()): ResolvedTheme {
  const resolved = resolveTheme(choice);
  const root = document.documentElement;
  if (root.dataset.theme !== resolved) root.dataset.theme = resolved;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", CHROME[resolved]);
  return resolved;
}

let state: ThemeState = { choice: "system", resolved: "light" };
if (typeof document !== "undefined") {
  const choice = readChoice();
  state = { choice, resolved: applyTheme(choice) };
}
const listeners = new Set<() => void>();
const SERVER_STATE: ThemeState = { choice: "system", resolved: "light" };

function update(choice: ThemeChoice) {
  state = { choice, resolved: applyTheme(choice) };
  listeners.forEach((l) => l());
}

export function setTheme(next: ThemeChoice) {
  try {
    if (next === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, next);
  } catch {
    // private window: the choice lasts until reload
  }
  update(next);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const mq = window.matchMedia?.(DARK_MQ);
  // "Same as device" follows the device when it changes (sunset, a system toggle).
  const onDevice = () => { if (state.choice === "system") update("system"); };
  // The same choice made in another tab of the app.
  const onStorage = (e: StorageEvent) => { if (e.key === THEME_KEY || e.key === null) update(readChoice()); };
  mq?.addEventListener("change", onDevice);
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    mq?.removeEventListener("change", onDevice);
    window.removeEventListener("storage", onStorage);
  };
}

export function useTheme() {
  const current = useSyncExternalStore(subscribe, () => state, () => SERVER_STATE);
  return { choice: current.choice, resolved: current.resolved, setTheme };
}
