import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LabelWithHint } from "../SettingsHint";
import { formatError } from "../../../../shared/lib/errorMessage";

interface KeyBackupInfo {
    fingerprint: string;
    createdAt: number;
}

interface E2eKeyPanelProps {
    t: (key: string) => string;
    e2eKey: string;
    saveE2eKey: (value: string) => Promise<void>;
    /** Distinguishes the hint state of the two pages that show this panel. */
    hintPrefix: string;
}

/**
 * The shared key that seals MQTT messages and WebDAV files
 * (docs/E2E-ENCRYPTION.md). Shown inside both sync pages rather than on a page
 * of its own: people set up "sync", not "encryption". Both copies edit the
 * same setting.
 */
const E2eKeyPanel = ({ t, e2eKey, saveE2eKey, hintPrefix }: E2eKeyPanelProps) => {
    const [fingerprint, setFingerprint] = useState<string | null>(null);
    const [draft, setDraft] = useState("");
    const [draftInvalid, setDraftInvalid] = useState(false);
    const [revealed, setRevealed] = useState(false);
    // Rotating or removing the key cuts this device off until every other
    // device changes too, so both take a second click.
    const [armed, setArmed] = useState<"rotate" | "disable" | null>(null);

    useEffect(() => {
        if (!e2eKey) {
            setFingerprint(null);
            return;
        }
        invoke<string | null>("e2e_key_fingerprint", { key: e2eKey }).then(setFingerprint).catch(() => setFingerprint(null));
    }, [e2eKey]);

    const apply = async (value: string) => {
        await saveE2eKey(value);
        setArmed(null);
        setRevealed(false);
        setDraft("");
        setDraftInvalid(false);
    };

    const saveDraft = async () => {
        const valid = await invoke<string | null>("e2e_key_fingerprint", { key: draft }).catch(() => null);
        if (!valid) {
            setDraftInvalid(true);
            return;
        }
        await apply(draft.trim());
    };

    const confirmOr = (action: "rotate" | "disable", run: () => Promise<void>) => {
        if (armed === action) void run();
        else setArmed(action);
    };

    // ---- Cloud key backup (TZK1, notes/key-backup-spec.md) -----------------
    const [backupInfo, setBackupInfo] = useState<KeyBackupInfo | null>(null);
    const [backupInfoFailed, setBackupInfoFailed] = useState(false);
    const [backupPass, setBackupPass] = useState("");
    const [backupPassConfirm, setBackupPassConfirm] = useState("");
    const [restorePass, setRestorePass] = useState("");
    const [backupBusy, setBackupBusy] = useState(false);
    const [backupNotice, setBackupNotice] = useState("");
    const [backupError, setBackupError] = useState("");
    const [showRecovery, setShowRecovery] = useState(false);
    const [recoveryCopied, setRecoveryCopied] = useState(false);

    const refreshBackupInfo = useCallback(async () => {
        try {
            setBackupInfo(await invoke<KeyBackupInfo | null>("key_backup_info"));
            setBackupInfoFailed(false);
        } catch {
            setBackupInfoFailed(true);
        }
    }, []);

    useEffect(() => {
        void refreshBackupInfo();
    }, [refreshBackupInfo]);

    const createBackup = async () => {
        setBackupNotice("");
        setBackupError("");
        if (!backupPass) {
            setBackupError(t("e2e_backup_passphrase_required"));
            return;
        }
        if (backupPass !== backupPassConfirm) {
            setBackupError(t("e2e_backup_mismatch"));
            return;
        }
        setBackupBusy(true);
        try {
            await invoke<string>("create_key_backup", { passphrase: backupPass });
            setBackupPass("");
            setBackupPassConfirm("");
            setBackupNotice(t("e2e_backup_saved"));
            await refreshBackupInfo();
        } catch (error) {
            setBackupError(formatError(error, t));
        } finally {
            setBackupBusy(false);
        }
    };

    const restoreBackup = async () => {
        setBackupNotice("");
        setBackupError("");
        if (!restorePass) {
            setBackupError(t("e2e_backup_passphrase_required"));
            return;
        }
        setBackupBusy(true);
        try {
            await invoke<string>("restore_key_backup", { passphrase: restorePass });
            setRestorePass("");
            // The command already stored the key; pull it through the panel's
            // normal apply path so every open panel refreshes to it.
            const settings = await invoke<Record<string, string>>("get_settings");
            const restored = settings["e2e_key"] ?? "";
            if (restored) await apply(restored);
            setBackupNotice(t("e2e_backup_restored"));
            await refreshBackupInfo();
        } catch (error) {
            setBackupError(formatError(error, t));
        } finally {
            setBackupBusy(false);
        }
    };

    const copyRecovery = async () => {
        try {
            await navigator.clipboard.writeText(e2eKey);
            setRecoveryCopied(true);
            window.setTimeout(() => setRecoveryCopied(false), 2000);
        } catch {
            // Clipboard unavailable; the code stays visible for manual copying.
        }
    };

    return (
        <>
            <h4 className="settings-section-title">{t("e2e_section")}</h4>
            <p className="settings-section-desc">{t("e2e_shared_desc")}</p>
            {fingerprint ? (
                <>
                    <div className="setting-item">
                        <LabelWithHint label={t("e2e_fingerprint")} hint={t("e2e_fingerprint_hint")} hintKey={`${hintPrefix}_e2e_fingerprint`} />
                        <code className="e2e-fingerprint">{fingerprint}</code>
                    </div>
                    <div className="setting-item">
                        <LabelWithHint label={t("e2e_key")} hint={t("e2e_share_hint")} hintKey={`${hintPrefix}_e2e_key`} />
                        <button type="button" className="settings-action-button settings-action-button--small" onClick={() => setRevealed((value) => !value)}>
                            {t(revealed ? "e2e_hide_key" : "e2e_show_key")}
                        </button>
                    </div>
                    {revealed && <code className="e2e-key-text">{e2eKey}</code>}
                    <div className="setting-item">
                        <LabelWithHint label={t("e2e_manage")} hint={t("e2e_change_warning")} hintKey={`${hintPrefix}_e2e_manage`} />
                        <div className="e2e-actions">
                            <button type="button" className="settings-action-button settings-action-button--small" onClick={() => confirmOr("rotate", async () => apply(await invoke<string>("generate_e2e_key")))}>
                                {t(armed === "rotate" ? "e2e_confirm_again" : "e2e_rotate")}
                            </button>
                            <button type="button" className="settings-action-button settings-action-button--small" onClick={() => confirmOr("disable", () => apply(""))}>
                                {t(armed === "disable" ? "e2e_confirm_again" : "e2e_disable")}
                            </button>
                        </div>
                    </div>
                </>
            ) : (
                <>
                    <div className="setting-item">
                        <LabelWithHint
                            label={t("e2e_off")}
                            hint={`${t("e2e_before_enable")}\n${t("e2e_upgrade_first")}\n${t("e2e_plaintext_dropped")}`}
                            hintKey={`${hintPrefix}_e2e_off`}
                        />
                        <button type="button" className="settings-action-button settings-action-button--small" onClick={async () => apply(await invoke<string>("generate_e2e_key"))}>
                            {t("e2e_generate")}
                        </button>
                    </div>
                    <div className="setting-item">
                        <input
                            className="search-input settings-field"
                            type="password"
                            autoComplete="off"
                            spellCheck={false}
                            value={draft}
                            placeholder={t("e2e_paste_placeholder")}
                            aria-label={t("e2e_paste_placeholder")}
                            aria-invalid={draftInvalid}
                            onChange={(e) => {
                                setDraft(e.target.value);
                                setDraftInvalid(false);
                            }}
                        />
                        <button type="button" className="settings-action-button settings-action-button--small" disabled={!draft.trim()} onClick={() => void saveDraft()}>
                            {t("e2e_save")}
                        </button>
                    </div>
                    {draftInvalid && <div className="settings-notice">{t("e2e_invalid")}</div>}
                </>
            )}

            <h4 className="settings-section-title">{t("e2e_backup_section")}</h4>
            <p className="settings-section-desc">{t("e2e_backup_desc")}</p>
            <div className="setting-item">
                <LabelWithHint label={t("e2e_backup_status")} hint={t("e2e_backup_desc")} hintKey={`${hintPrefix}_e2e_backup_status`} />
                {backupInfo ? (
                    <span>
                        <code className="e2e-fingerprint">{backupInfo.fingerprint}</code>{" "}
                        {t("e2e_backup_created_at")} {new Date(backupInfo.createdAt).toLocaleString()}
                    </span>
                ) : (
                    <span>{backupInfoFailed ? t("e2e_backup_unreachable") : t("e2e_backup_none")}</span>
                )}
            </div>
            {backupInfo && fingerprint && backupInfo.fingerprint !== fingerprint && (
                <div className="settings-notice">{t("e2e_backup_stale")}</div>
            )}
            {e2eKey && (
                <>
                    <div className="setting-item">
                        <input
                            className="search-input settings-field"
                            type="password"
                            autoComplete="off"
                            value={backupPass}
                            placeholder={t("e2e_backup_passphrase")}
                            aria-label={t("e2e_backup_passphrase")}
                            onChange={(e) => setBackupPass(e.target.value)}
                        />
                        <input
                            className="search-input settings-field"
                            type="password"
                            autoComplete="off"
                            value={backupPassConfirm}
                            placeholder={t("e2e_backup_passphrase_confirm")}
                            aria-label={t("e2e_backup_passphrase_confirm")}
                            onChange={(e) => setBackupPassConfirm(e.target.value)}
                        />
                        <button type="button" className="settings-action-button settings-action-button--small" disabled={backupBusy} onClick={() => void createBackup()}>
                            {t("e2e_backup_create")}
                        </button>
                    </div>
                    <div className="setting-item">
                        <LabelWithHint label={t("e2e_recovery_label")} hint={t("e2e_recovery_warning")} hintKey={`${hintPrefix}_e2e_recovery`} />
                        <button type="button" className="settings-action-button settings-action-button--small" onClick={() => setShowRecovery((value) => !value)}>
                            {t(showRecovery ? "e2e_recovery_hide" : "e2e_recovery_show")}
                        </button>
                    </div>
                    {showRecovery && (
                        <>
                            <code className="e2e-key-text">{e2eKey}</code>
                            <div className="setting-item">
                                <span className="settings-notice">{t("e2e_recovery_warning")}</span>
                                <button type="button" className="settings-action-button settings-action-button--small" onClick={() => void copyRecovery()}>
                                    {t(recoveryCopied ? "e2e_recovery_copied" : "e2e_recovery_copy")}
                                </button>
                            </div>
                        </>
                    )}
                </>
            )}
            <div className="setting-item">
                <input
                    className="search-input settings-field"
                    type="password"
                    autoComplete="off"
                    value={restorePass}
                    placeholder={t("e2e_backup_passphrase")}
                    aria-label={t("e2e_backup_passphrase")}
                    onChange={(e) => setRestorePass(e.target.value)}
                />
                <button type="button" className="settings-action-button settings-action-button--small" disabled={backupBusy} onClick={() => void restoreBackup()}>
                    {t("e2e_backup_restore")}
                </button>
            </div>
            {backupNotice && <div className="settings-notice">{backupNotice}</div>}
            {backupError && <div className="settings-notice">{backupError}</div>}
        </>
    );
};

export default E2eKeyPanel;
