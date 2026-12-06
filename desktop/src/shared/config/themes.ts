import { isMacPlatform } from "../lib/platform";

/**
 * The theme system is gone: the app ships one fixed appearance per platform
 * (Mica on Windows, the macOS system look on macOS). This module only resolves
 * that default and cleans up classes/settings left by the retired themes.
 */

export const WINDOWS_THEME_ID = "mica";
export const MACOS_THEME_ID = "macos";

export const getDefaultTheme = (): string =>
  isMacPlatform() ? MACOS_THEME_ID : WINDOWS_THEME_ID;

export const DEFAULT_THEME = getDefaultTheme();

// Every theme class that ever shipped, so windows opened under an old build
// (or a stored setting) get fully cleaned before the default class is applied.
export const THEME_CLASS_NAMES = [
  "theme-mica",
  "theme-macos",
  "theme-acrylic",
  "theme-retro",
  "theme-sticky-note",
  "theme-paper",
  "theme-terminal",
  "theme-receipt",
  "theme-ink",
  "theme-sakura"
];

/** Any stored theme id — built-in, retired or installed — resolves to the default. */
export const normalizeThemeId = (_themeId: string): string => getDefaultTheme();

/** One-way migration: a stored non-default theme is rewritten to the default. */
export const migrateThemeSettings = (settings: Record<string, string>) => {
  const stored = settings["app.theme"];
  if (stored === undefined || stored === getDefaultTheme()) return settings;
  return { ...settings, "app.theme": getDefaultTheme() };
};

export const supportsCustomBackground = (_themeId: string): boolean => true;

export const supportsSurfaceOpacity = (_themeId: string): boolean => true;

export const clearThemeClasses = (...targets: Array<Element | null | undefined>) => {
  for (const target of targets) {
    if (!target) continue;
    target.classList.remove(...THEME_CLASS_NAMES);
    // Also remove classes of themes installed from packages.
    const toRemove = [...target.classList].filter((c) =>
      c.startsWith("theme-store-")
    );
    if (toRemove.length > 0) target.classList.remove(...toRemove);
  }
};

export const applyThemeClasses = (
  _themeId: string,
  ...targets: Array<Element | null | undefined>
) => {
  clearThemeClasses(...targets);
  for (const target of targets) {
    if (!target) continue;
    target.classList.add(`theme-${getDefaultTheme()}`);
  }
};
