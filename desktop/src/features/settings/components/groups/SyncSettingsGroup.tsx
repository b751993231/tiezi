import type { ComponentType, ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import ConfigShareQr from "../ConfigShareQr";
import { SettingSwitch } from "../SettingControls";
import {
    buildFullConfigQrPayload,
    isFullConfigQrReady,
} from "../../utils/configQr";
import E2eKeyPanel from "./E2eKeyPanel";

interface LabelWithHintProps {
    label: string;
    hint?: string | ReactNode;
    hintKey: string;
}

interface SyncSettingsGroupProps {
    t: (key: string) => string;
    collapsed: boolean;
    onToggle: () => void;
    LabelWithHint: ComponentType<LabelWithHintProps>;
    relayEnabled: boolean;
    relayStatus: "connected" | "disconnected" | "connecting";
    relayLastError: { reason: string; at_unix: number } | null;
    setRelayEnabled: (val: boolean) => void;
    saveRelay: (key: string, val: string) => void;
    relayUrl: string;
    setRelayUrl: (val: string) => void;
    relayToken: string;
    setRelayToken: (val: string) => void;
    relayNotificationEnabled: boolean;
    setRelayNotificationEnabled: (val: boolean) => void;
    e2eKey: string;
    saveE2eKey: (value: string) => Promise<void>;
    /** WebDAV fields, so this section's QR can carry the full phone setup. */
    cloudSyncWebdavUrl: string;
    cloudSyncWebdavUsername: string;
    cloudSyncWebdavPassword: string;
    cloudSyncWebdavBasePath: string;
}

const SyncSettingsGroup = ({
    t,
    collapsed,
    onToggle,
    LabelWithHint,
    relayEnabled,
    relayStatus,
    relayLastError,
    setRelayEnabled,
    saveRelay,
    relayUrl,
    setRelayUrl,
    relayToken,
    setRelayToken,
    relayNotificationEnabled,
    setRelayNotificationEnabled,
    e2eKey,
    saveE2eKey,
    cloudSyncWebdavUrl,
    cloudSyncWebdavUsername,
    cloudSyncWebdavPassword,
    cloudSyncWebdavBasePath
}: SyncSettingsGroupProps) => (
    <div className={`settings-group ${collapsed ? 'collapsed' : ''}`}>
        <button type="button" className="group-header" aria-expanded={!collapsed} onClick={onToggle}>
            <div className="group-header-title">
                <h3>{t('sync_settings')}</h3>
                {relayEnabled && (
                    <span
                        className={`settings-status-dot is-${relayStatus}`}
                        title={t(`relay_status_${relayStatus}`)}
                    />
                )}
            </div>
            {collapsed ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
        </button>
        {!collapsed && (
            <div className="group-content">
                <div className="setting-item">
                    <div className="item-label-group">
                        <span className="item-label">{t('enable_sync')}</span>
                        {/* The header dot alone doesn't say what its colour means. */}
                        {relayEnabled && <span className="item-desc">{t(`relay_status_${relayStatus}`)}</span>}
                    </div>
                    <SettingSwitch
                        checked={relayEnabled}
                        onChange={(e) => {
                            const val = e.target.checked;
                            setRelayEnabled(val);
                            saveRelay('relay_enabled', String(val));
                        }}
                    />
                </div>
                {relayEnabled && relayStatus !== "connected" && relayLastError && (
                    <div className="setting-item is-child">
                        <span className="item-desc">{t('relay_last_error')}: {relayLastError.reason} · {new Date(relayLastError.at_unix * 1000).toLocaleString()}</span>
                    </div>
                )}
                {relayEnabled && (
                    <>
                        <div className="setting-item is-child">
                            <LabelWithHint
                                label={t('relay_notification_enabled')}
                                hint={t('relay_notification_enabled_hint')}
                                hintKey="relay_notification_enabled"
                            />
                            <SettingSwitch
                                checked={relayNotificationEnabled}
                                onChange={(e) => {
                                    const val = e.target.checked;
                                    setRelayNotificationEnabled(val);
                                    saveRelay('relay_notification_enabled', String(val));
                                }}
                            />
                        </div>

                        <h4 className="settings-section-title">{t('settings_section_connection')}</h4>
                        <div className="setting-item">
                            <LabelWithHint
                                label={t('relay_url')}
                                hint={t('relay_url_hint')}
                                hintKey="relay_url"
                            />
                            <input
                                className="search-input settings-field"
                                value={relayUrl}
                                onChange={e => { setRelayUrl(e.target.value); saveRelay('relay_url', e.target.value); }}
                                placeholder="wss://nas.example.com:8765"
                            />
                        </div>
                        <div className="setting-item">
                            <div className="item-label-group"><span className="item-label">{t('relay_token')}</span></div>
                            <input
                                className="search-input settings-field"
                                type="password"
                                value={relayToken}
                                onChange={e => { setRelayToken(e.target.value); saveRelay('relay_token', e.target.value); }}
                                placeholder={t('relay_token_placeholder')}
                            />
                        </div>
                        {/* E2E is offered to every setup, new or not — the
                            panel itself renders the generate/paste form while
                            no key is set. Above the QR code, which carries
                            the key while one is set. */}
                        <E2eKeyPanel t={t} e2eKey={e2eKey} saveE2eKey={saveE2eKey} hintPrefix="relay" />
                        {(() => {
                            const fullQr = buildFullConfigQrPayload({
                                webdav: {
                                    url: cloudSyncWebdavUrl,
                                    username: cloudSyncWebdavUsername,
                                    password: cloudSyncWebdavPassword,
                                    basePath: cloudSyncWebdavBasePath,
                                },
                                relay: { url: relayUrl, token: relayToken },
                                e2eKey,
                            });
                            return (
                                <ConfigShareQr
                                    value={JSON.stringify(fullQr)}
                                    ready={isFullConfigQrReady(fullQr)}
                                    title={t('full_config_qr_title')}
                                    hint={t('full_config_qr_hint')}
                                    emptyHint={t('full_config_qr_empty')}
                                    revealLabel={t('config_qr_reveal')}
                                    revealHint={t('config_qr_reveal_hint')}
                                    details={[
                                        ...(cloudSyncWebdavUrl.trim() ? [`${t('config_qr_webdav_label')}: ${cloudSyncWebdavUrl.trim()}`] : []),
                                        ...(relayUrl.trim() && relayToken.trim() ? [`${t('config_qr_relay_label')}: ${relayUrl.trim()}`] : [t('config_qr_relay_missing')]),
                                        cloudSyncWebdavPassword ? t('config_qr_password_included') : t('config_qr_password_missing'),
                                        e2eKey.trim() ? t('config_qr_e2e_included') : t('config_qr_e2e_missing'),
                                    ]}
                                />
                            );
                        })()}
                    </>
                )}
            </div>
        )}
    </div>
);

export default SyncSettingsGroup;
