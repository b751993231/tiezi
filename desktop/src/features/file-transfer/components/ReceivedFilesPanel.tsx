import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { ExternalLink, Folder, FolderOpen, RefreshCw } from "lucide-react";
import type { ReceivedFileInfo } from "../types";
import {
    TransferFileTypeIcon,
    formatTransferBytes,
    formatMessageDay,
    formatMessageTime,
} from "../utils/transferHelpers";
import { isMacPlatform } from "../../../shared/lib/platform";

export interface ReceivedFilesPanelProps {
    t: (key: string) => string;
}

/**
 * The received-files list: every file that arrived over LAN transfer, with
 * its name, size, receive time and sender. Backed by the
 * `list_received_files` command (transfer records + a scan of the receive
 * folder), so it survives restarts — unlike the chat stream, which used to
 * be the only place a received file showed up at all.
 */
export const ReceivedFilesPanel = ({ t }: ReceivedFilesPanelProps) => {
    const [files, setFiles] = useState<ReceivedFileInfo[]>([]);
    const [receiveDir, setReceiveDir] = useState("");

    const load = useCallback(async () => {
        try {
            const [list, dir] = await Promise.all([
                invoke<ReceivedFileInfo[]>("list_received_files"),
                invoke<string>("get_active_file_transfer_path"),
            ]);
            setFiles(list);
            setReceiveDir(dir);
        } catch (error) {
            console.warn("Failed to load received files", error);
        }
    }, []);

    useEffect(() => {
        void load();
        let disposed = false;
        let unlisten: (() => void) | undefined;
        // A finished incoming transfer appends a chat message; refresh then.
        void listen("new-chat-message", () => {
            void load();
        }).then((fn) => {
            if (disposed) fn();
            else unlisten = fn;
        });
        return () => {
            disposed = true;
            unlisten?.();
        };
    }, [load]);

    const openFile = async (file: ReceivedFileInfo) => {
        if (!file.exists) return;
        try {
            await invoke("open_file_with_default_app", { filePath: file.path });
        } catch (error) {
            console.error("Failed to open received file", error);
            void emit("toast", t("ft_open_content_failed"));
        }
    };

    const revealFile = async (file: ReceivedFileInfo) => {
        if (!file.exists) return;
        try {
            await invoke("open_file_location", { filePath: file.path });
        } catch (error) {
            console.error("Failed to reveal received file", error);
        }
    };

    const openReceiveDir = async () => {
        try {
            await invoke("open_file_transfer_folder");
        } catch (error) {
            console.error("Failed to open receive folder", error);
            void emit("toast", t("ft_open_folder_failed"));
        }
    };

    return (
        <div className="wt-received-panel">
            <div className="wt-received-dirbar">
                <div className="wt-received-dir-info">
                    <span className="wt-received-dir-label">{t("ft_received_dir_label")}</span>
                    <span className="wt-received-dir-path" title={receiveDir}>
                        {receiveDir}
                    </span>
                </div>
                <div className="wt-received-dir-actions">
                    <button
                        type="button"
                        className="wt-received-icon-btn"
                        title={t("ft_refresh")}
                        aria-label={t("ft_refresh")}
                        onClick={() => void load()}
                    >
                        <RefreshCw size={14} strokeWidth={2.2} />
                    </button>
                    <button
                        type="button"
                        className="wt-received-open-dir-btn"
                        onClick={() => void openReceiveDir()}
                    >
                        <FolderOpen size={14} strokeWidth={2.2} />
                        <span>{t("ft_open_save_folder")}</span>
                    </button>
                </div>
            </div>

            {files.length === 0 ? (
                <div className="wt-empty-state">
                    <div className="wt-empty-copy">{t("ft_no_received_files")}</div>
                </div>
            ) : (
                <div className="wt-received-list">
                    {files.map((file) => (
                        <div
                            key={file.path}
                            className={`wt-received-row${file.exists ? "" : " is-missing"}`}
                            onDoubleClick={() => void openFile(file)}
                            title={file.path}
                        >
                            <div className="wt-received-icon">
                                <TransferFileTypeIcon filePath={file.path} fileName={file.name} />
                            </div>
                            <div className="wt-received-main">
                                <div className="wt-received-name">{file.name}</div>
                                <div className="wt-received-meta">
                                    <span>{formatTransferBytes(file.size)}</span>
                                    <span>
                                        {formatMessageDay(file.received_at, t)}{" "}
                                        {formatMessageTime(file.received_at)}
                                    </span>
                                    <span>
                                        {file.sender_name
                                            ? t("ft_from_sender").replace("{name}", file.sender_name)
                                            : t("ft_source_local")}
                                    </span>
                                    {!file.exists && (
                                        <span className="wt-received-missing">{t("ft_file_missing")}</span>
                                    )}
                                </div>
                            </div>
                            <div className="wt-received-actions">
                                <button
                                    type="button"
                                    className="wt-received-icon-btn"
                                    title={t("open")}
                                    aria-label={t("open")}
                                    disabled={!file.exists}
                                    onClick={() => void openFile(file)}
                                >
                                    <ExternalLink size={15} strokeWidth={2.2} />
                                </button>
                                <button
                                    type="button"
                                    className="wt-received-icon-btn"
                                    title={t(isMacPlatform() ? "show_in_finder" : "show_in_explorer")}
                                    aria-label={t(isMacPlatform() ? "show_in_finder" : "show_in_explorer")}
                                    disabled={!file.exists}
                                    onClick={() => void revealFile(file)}
                                >
                                    <Folder size={15} strokeWidth={2.2} />
                                </button>
                            </div>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
};
