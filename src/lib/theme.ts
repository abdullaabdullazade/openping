"use client";

// Slack's Preferences › Themes: Light, Dark, or follow the OS. Kept per device
// (like the sound switch). The <html class="dark"> is set before first paint by
// THEME_SCRIPT in the root layout, so a dark reload never flashes white.

import { useSyncExternalStore } from "react";

export type Theme = "light" | "dark" | "system";
const KEY = "openping.theme";
const listeners = new Set<() => void>();

export const getTheme = (): Theme => {
  if (typeof localStorage === "undefined") return "light";
  const t = localStorage.getItem(KEY);
  return t === "dark" || t === "system" ? t : "light";
};

export const isDark = (t: Theme) => t === "dark" || (t === "system" && matchMedia("(prefers-color-scheme: dark)").matches);

export function applyTheme() {
  document.documentElement.classList.toggle("dark", isDark(getTheme()));
}

export function setTheme(t: Theme) {
  localStorage.setItem(KEY, t);
  applyTheme();
  listeners.forEach((l) => l());
}

if (typeof window !== "undefined") {
  // "Sync with OS": follow the OS switching while the app is open
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);
  // another tab changed it
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    applyTheme();
    listeners.forEach((l) => l());
  });
}

export const useTheme = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getTheme,
    () => "light" as Theme
  );
