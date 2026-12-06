import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { applyThemeClasses } from "../config/themes";

interface UseSettingsApplyOptions {
  theme: string;
  colorMode: string;

  compactMode: boolean;
  compactShowTime: boolean;
  hideUnselectedItemActions: boolean;
  settingsLoaded: boolean;
  clipboardItemFontSize: number;
  clipboardTagFontSize: number;
  surfaceOpacity: number;
  showAppBorder: boolean;
}

export const useSettingsApply = ({
  theme,
  colorMode,

  compactMode,
  compactShowTime,
  hideUnselectedItemActions,
  settingsLoaded,
  clipboardItemFontSize,
  clipboardTagFontSize,
  surfaceOpacity,
  showAppBorder
}: UseSettingsApplyOptions) => {
  useEffect(() => {
    if (!settingsLoaded) return;

    const root = document.documentElement;
    const body = document.body;

    let disposed = false;

    const applyExplicitMode = (mode: "light" | "dark") => {
      if (disposed) return;
      root.classList.remove("light-mode", "dark-mode");
      body.classList.remove("light-mode", "dark-mode");
      if (mode === "dark") {
        root.classList.add("dark-mode");
        body.classList.add("dark-mode");
      } else {
        root.classList.add("light-mode");
        body.classList.add("light-mode");
      }
    };

    const applySystemMode = async () => {
      try {
        const current = await getCurrentWindow().theme();
        if (disposed) return;
        applyExplicitMode(current === "dark" ? "dark" : "light");
      } catch {
        if (disposed) return;
        const isDark =
          window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
        applyExplicitMode(isDark ? "dark" : "light");
      }
    };

    // The appearance is fixed: this only (re)applies the default theme class
    // and hands the same id to the backend's window-material code.
    const applySelectedTheme = () => {
      if (disposed) return;
      applyThemeClasses(theme, root, body);
      invoke("set_theme", {
        theme,
        colorMode,
        showAppBorder,
      }).catch(console.error);
    };

    applySelectedTheme();

    if (compactMode) {
      body.classList.add("compact-mode");
    } else {
      body.classList.remove("compact-mode");
    }

    body.classList.toggle("hide-unselected-item-actions", hideUnselectedItemActions);
    body.classList.toggle("compact-show-time", compactShowTime);
    root.classList.toggle("compact-show-time", compactShowTime);

    if (colorMode === "light") {
      applyExplicitMode("light");
    } else if (colorMode === "dark") {
      applyExplicitMode("dark");
    } else {
      applySystemMode();
    }

    let unlisten: (() => void) | null = null;
    let cleanupMedia: (() => void) | null = null;

    if (colorMode === "system") {
      getCurrentWindow()
        .onThemeChanged((event) => {
          if (disposed) return;
          const next = event?.payload === "dark" ? "dark" : "light";
          applyExplicitMode(next);
          applySelectedTheme();
        })
        .then((f) => {
          if (disposed) {
            f();
            return;
          }
          unlisten = f;
        });

      if (window.matchMedia) {
        const media = window.matchMedia("(prefers-color-scheme: dark)");
        const onChange = () => applyExplicitMode(media.matches ? "dark" : "light");
        if (media.addEventListener) {
          media.addEventListener("change", onChange);
          cleanupMedia = () => media.removeEventListener("change", onChange);
        } else {
          media.addListener(onChange);
          cleanupMedia = () => media.removeListener(onChange);
        }
      }
    }

    return () => {
      disposed = true;
      if (unlisten) unlisten();
      if (cleanupMedia) cleanupMedia();
    };
  }, [theme, colorMode, showAppBorder, settingsLoaded, compactMode, compactShowTime, hideUnselectedItemActions]);

  useEffect(() => {
    if (!settingsLoaded) return;
    const root = document.documentElement;
    root.style.setProperty("--clipboard-item-font-size", `${clipboardItemFontSize}px`);
    root.style.setProperty("--clipboard-tag-font-size", `${clipboardTagFontSize}px`);
    const safeSurfaceOpacity = Number.isFinite(surfaceOpacity)
      ? Math.min(100, Math.max(0, surfaceOpacity))
      : 50;
    const scale = Math.min(2, Math.max(0, safeSurfaceOpacity / 50));
    root.style.setProperty("--surface-opacity-scale", scale.toString());
  }, [clipboardItemFontSize, clipboardTagFontSize, surfaceOpacity, settingsLoaded]);
};
