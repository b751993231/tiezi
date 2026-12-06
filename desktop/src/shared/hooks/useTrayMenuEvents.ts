import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { isTauriRuntime } from "../lib/tauriRuntime";

// Sent by the tray menu (src-tauri/src/app/tray.rs) after it has opened the window.
const OPEN_SETTINGS_EVENT = "tray-open-settings";

interface UseTrayMenuEventsOptions {
  t: (key: string) => string;
  pushToast: (msg: string, duration?: number) => number;
  openSettings: () => void;
}

/**
 * "Settings…" shows the settings page. (The tray's former "Check for
 * Updates…" entry went away with the updater in this fork.)
 */
export const useTrayMenuEvents = ({ t, pushToast, openSettings }: UseTrayMenuEventsOptions) => {
  const latest = useRef({ t, pushToast, openSettings });
  latest.current = { t, pushToast, openSettings };

  useEffect(() => {
    if (!isTauriRuntime()) return;

    const unlistenSettings = listen(OPEN_SETTINGS_EVENT, () => latest.current.openSettings());

    return () => {
      unlistenSettings.then((f) => f()).catch(() => {});
    };
  }, []);
};
