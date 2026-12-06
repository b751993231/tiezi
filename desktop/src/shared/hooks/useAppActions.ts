import { useCallback, useRef } from "react";
import { failureText } from "../lib/errorMessage";
import { invoke } from "@tauri-apps/api/core";

interface UseAppActionsOptions {
  t: (key: string) => string;
  relayEnabled: boolean;
  cloudSyncEnabled: boolean;
  openConfirm: (opts: { title: string; message: string; danger?: boolean; confirmLabel?: string; onConfirm: () => void }) => void;
  closeConfirm: () => void;
  pushToast: (msg: string, duration?: number) => number;
  fetchHistory: (reset?: boolean) => Promise<void>;
}

const RELAY_RESTART_DEBOUNCE_MS = 1200;

export const useAppActions = ({
  t,
  relayEnabled,
  cloudSyncEnabled,
  openConfirm,
  closeConfirm,
  pushToast,
  fetchHistory
}: UseAppActionsOptions) => {
  // Typing in a connection field saves on every keystroke. Restart once the
  // user pauses instead of reconnecting per character.
  const relayRestartTimer = useRef<number | null>(null);
  const saveRelay = useCallback(
    async (key: string, value: string) => {
      try {
        await invoke("save_setting", { key, value });
        const relayKeys = [
          "relay_enabled",
          "relay_url",
          "relay_token"
        ];
        const shouldRestart = (key === "relay_enabled" && value === "true") || (relayKeys.includes(key) && relayEnabled);
        if (!shouldRestart) return;
        if (relayRestartTimer.current !== null) window.clearTimeout(relayRestartTimer.current);
        const delay = key === "relay_enabled" ? 0 : RELAY_RESTART_DEBOUNCE_MS;
        relayRestartTimer.current = window.setTimeout(() => {
          relayRestartTimer.current = null;
          invoke("restart_relay_client").catch((err) => console.error("Relay restart failed", err));
        }, delay);
      } catch (err) {
        console.error("Relay Set save failed", err);
      }
    },
    [relayEnabled]
  );

  const clearHistory = useCallback(() => {
    openConfirm({
      title: t("clear_confirm_title"),
      message: t("clear_confirm_message"),
      danger: true,
      confirmLabel: t("clear_confirm_action"),
      onConfirm: async () => {
        try {
          await invoke("clear_clipboard_history");
          fetchHistory(true);
        } catch (err) {
          console.error("清空失败", err);
          pushToast(failureText(t("clear_history_failed"), err), 4000);
        }
        closeConfirm();
      }
    });
  }, [closeConfirm, fetchHistory, openConfirm, pushToast, t]);

  const handleResetSettings = useCallback(() => {
    openConfirm({
      title: t("reset_defaults"),
      message: t("reset_confirm"),
      danger: true,
      confirmLabel: t("reset_confirm_action"),
      onConfirm: async () => {
        try {
          await invoke("reset_settings");
          window.location.reload();
        } catch (err) {
          const errorMsg = failureText(t("reset_failed"), err);
          pushToast(errorMsg, 3000);
        }
        closeConfirm();
      }
    });
  }, [closeConfirm, openConfirm, pushToast, t]);

  const saveCloudSync = useCallback(
    async (key: string, value: string) => {
      try {
        if (key === "cloud_sync_enabled" && value === "false") {
          await invoke("stop_cloud_sync_client");
        }
        await invoke("save_setting", { key, value });
        const cloudKeys = [
          "cloud_sync_enabled",
          "cloud_sync_auto",
          "cloud_sync_provider",
          "cloud_sync_server",
          "cloud_sync_api_key",
          "cloud_sync_interval_sec",
          "cloud_sync_snapshot_interval_min",
          "cloud_sync_webdav_url",
          "cloud_sync_webdav_username",
          "cloud_sync_webdav_password",
          "cloud_sync_webdav_base_path",
          "cloud_sync_content_prefs"
        ];
        if (key === "cloud_sync_enabled") {
          if (value !== "false") {
            await invoke("restart_cloud_sync_client");
          }
        } else if (cloudKeys.includes(key) && cloudSyncEnabled) {
          await invoke("restart_cloud_sync_client");
        }
      } catch (err) {
        console.error("Cloud sync setting save failed", err);
      }
    },
    [cloudSyncEnabled]
  );

  return { saveRelay, saveCloudSync, clearHistory, handleResetSettings };
};
