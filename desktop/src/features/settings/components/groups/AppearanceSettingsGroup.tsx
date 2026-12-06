import type { ComponentType, ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open, message } from "@tauri-apps/plugin-dialog";
import { withNativeDialog } from "../../../../shared/lib/focus";
import { ChevronDown, ChevronRight, X } from "lucide-react";
import { isMacPlatform, isWindowsPlatform } from "../../../../shared/lib/platform";
import type { Locale } from "../../../../shared/types";
import { SettingRange, SettingSwitch } from "../SettingControls";

interface LabelWithHintProps {
    label: string;
    hint?: string | ReactNode;
    hintKey: string;
}

interface AppearanceSettingsGroupProps {
    t: (key: string) => string;
    collapsed: boolean;
    onToggle: () => void;
    LabelWithHint: ComponentType<LabelWithHintProps>;
    colorMode: string;
    setColorMode: (val: string) => void;
    language: Locale;
    setLanguage: (val: Locale) => void;
    showAppBorder: boolean;
    setShowAppBorder: (val: boolean) => void;
    showSourceAppIcon: boolean;
    setShowSourceAppIcon: (val: boolean) => void;
    hideUnselectedItemActions: boolean;
    setHideUnselectedItemActions: (val: boolean) => void;

    compactMode: boolean;
    setCompactMode: (val: boolean) => void;
    compactShowTime: boolean;
    setCompactShowTime: (val: boolean) => void;
    splitViewEnabled: boolean;
    setSplitViewEnabled: (val: boolean) => void;
    clipboardItemFontSize: number;
    setClipboardItemFontSize: (val: number) => void;
    clipboardTagFontSize: number;
    setClipboardTagFontSize: (val: number) => void;
    customBackground: string;
    setCustomBackground: (val: string) => void;
    customBackgroundOpacity: number;
    setCustomBackgroundOpacity: (val: number) => void;
    surfaceOpacity: number;
    setSurfaceOpacity: (val: number) => void;
    saveAppSetting: (key: string, val: string) => void;
}

const AppearanceSettingsGroup = ({
    t,
    collapsed,
    onToggle,
    LabelWithHint,
    colorMode,
    setColorMode,
    language,
    setLanguage,
    showAppBorder,
    setShowAppBorder,
    showSourceAppIcon,
    setShowSourceAppIcon,
    hideUnselectedItemActions,
    setHideUnselectedItemActions,

    compactMode,
    setCompactMode,
    compactShowTime,
    setCompactShowTime,
    splitViewEnabled,
    setSplitViewEnabled,
    clipboardItemFontSize,
    setClipboardItemFontSize,
    clipboardTagFontSize,
    setClipboardTagFontSize,
    customBackground,
    setCustomBackground,
    customBackgroundOpacity,
    setCustomBackgroundOpacity,
    surfaceOpacity,
    setSurfaceOpacity,
    saveAppSetting
}: AppearanceSettingsGroupProps) => {
    // The fixed default appearance supports a custom background on both
    // platforms. On macOS the window material is opaque, so the surface
    // opacity slider only has an effect together with a background image.
    const showSurfaceOpacityControls = !isMacPlatform() || Boolean(customBackground);

    const chooseBackground = async () => {
        try {
            const selected = await withNativeDialog(async () => {
                const path = await open({
                    multiple: false,
                    title: t('choose_background'),
                    filters: [{
                        name: 'Image',
                        extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif']
                    }]
                });
                if (!path || typeof path !== 'string') return null;

                try {
                    const stats = await invoke<{ size: number }>('get_file_size', { path });
                    const maxSize = 10 * 1024 * 1024;
                    if (stats.size > maxSize) {
                        await message(
                            t('background_size_error'),
                            { title: t('error'), kind: 'error' }
                        );
                        return null;
                    }
                } catch (e) { console.warn(e); }

                return path;
            }, "settings:choose-background");
            if (selected && typeof selected === 'string') {
                setCustomBackground(selected);
                saveAppSetting('custom_background', selected);
            }
        } catch (err) {
            console.error(err);
        }
    };

    return (
    <div className={`settings-group ${collapsed ? 'collapsed' : ''}`}>
        <button type="button" className="group-header" aria-expanded={!collapsed} onClick={onToggle}>
            <h3>{t('appearance_settings')}</h3>
            {collapsed ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
        </button>
        {!collapsed && (
            <div className="group-content">
                <div className="setting-item">
                    <div className="item-label-group">
                        <span className="item-label">{t('color_mode')}</span>
                    </div>
                    <div className="settings-inline-choice-row" role="group" aria-label={t('color_mode')}>
                        {[
                            { id: 'system', name: t('mode_system') },
                            { id: 'light', name: t('mode_light') },
                            { id: 'dark', name: t('mode_dark') }
                        ].map(modeItem => (
                            <button
                                key={modeItem.id}
                                type="button"
                                aria-pressed={colorMode === modeItem.id}
                                onClick={() => {
                                    setColorMode(modeItem.id);
                                    saveAppSetting('color_mode', modeItem.id);
                                }}
                                className={`btn-icon settings-inline-choice-btn ${colorMode === modeItem.id ? 'active' : ''}`}
                            >
                                {modeItem.name}
                            </button>
                        ))}
                    </div>
                </div>

                <div className="setting-item">
                    <div className="item-label-group">
                        <span className="item-label">{t('language')}</span>
                    </div>
                    <div className="settings-inline-choice-row" role="group" aria-label={t('language')}>
                        {[
                            { id: 'zh', name: '简体' },
                            { id: 'tw', name: '繁體' },
                            { id: 'en', name: 'English' }
                        ].map(lang => (
                            <button
                                key={lang.id}
                                type="button"
                                aria-pressed={language === lang.id}
                                onClick={() => {
                                    setLanguage(lang.id as Locale);
                                    saveAppSetting('language', lang.id);
                                }}
                                className={`btn-icon settings-inline-choice-btn ${language === lang.id ? 'active' : ''}`}
                            >
                                {lang.name}
                            </button>
                        ))}
                    </div>
                </div>

                <h4 className="settings-section-title">{t('settings_section_list')}</h4>
                {isWindowsPlatform() && (
                    <div className="setting-item">
                        <LabelWithHint
                            label={t('show_app_border')}
                            hint={t('show_app_border_hint')}
                            hintKey="show_app_border"
                        />
                        <SettingSwitch
                            checked={showAppBorder}
                            onChange={(e) => {
                                const val = e.target.checked;
                                setShowAppBorder(val);
                                saveAppSetting('show_app_border', String(val));
                            }}
                        />
                    </div>
                )}

                <div className="setting-item">
                    <LabelWithHint
                        label={t('show_source_app_icon')}
                        hint={t('show_source_app_icon_hint')}
                        hintKey="show_source_app_icon"
                    />
                    <SettingSwitch
                        checked={showSourceAppIcon}
                        onChange={(e) => {
                            const val = e.target.checked;
                            setShowSourceAppIcon(val);
                            saveAppSetting('show_source_app_icon', String(val));
                        }}
                    />
                </div>

                <div className="setting-item">
                    <LabelWithHint
                        label={t('hide_unselected_item_actions')}
                        hint={t('hide_unselected_item_actions_hint')}
                        hintKey="hide_unselected_item_actions"
                    />
                    <SettingSwitch
                        checked={hideUnselectedItemActions}
                        onChange={(e) => {
                            const val = e.target.checked;
                            setHideUnselectedItemActions(val);
                            saveAppSetting('hide_unselected_item_actions', String(val));
                        }}
                    />
                </div>

                <div className="setting-item">
                    <LabelWithHint
                        label={t('compact_mode')}
                        hint={t('compact_mode_hint')}
                        hintKey="compact_mode"
                    />
                    <SettingSwitch
                        checked={compactMode}
                        onChange={(e) => {
                            const val = e.target.checked;
                            setCompactMode(val);
                            saveAppSetting('compact_mode', String(val));
                        }}
                    />
                </div>

                {compactMode && (
                    <div className="setting-item is-child">
                        <div className="item-label-group">
                            <span className="item-label">{t('compact_show_time')}</span>
                        </div>
                        <SettingSwitch
                            checked={compactShowTime}
                            onChange={(e) => {
                                const val = e.target.checked;
                                setCompactShowTime(val);
                                saveAppSetting('compact_show_time', String(val));
                            }}
                        />
                    </div>
                )}

                <div className="setting-item">
                    <LabelWithHint
                        label={t('split_view')}
                        hint={t('split_view_hint')}
                        hintKey="split_view"
                    />
                    <SettingSwitch
                        aria-label={t('split_view')}
                        checked={splitViewEnabled}
                        onChange={(e) => {
                            const val = e.target.checked;
                            setSplitViewEnabled(val);
                            saveAppSetting('split_view', String(val));
                        }}
                    />
                </div>

                <div className="setting-item">
                    <LabelWithHint
                        label={t('clipboard_item_font_size')}
                        hint={t('clipboard_item_font_size_hint')}
                        hintKey="clipboard_item_font_size"
                    />
                    <SettingRange
                        aria-label={t('clipboard_item_font_size')}
                        min={11}
                        max={18}
                        step={1}
                        value={clipboardItemFontSize}
                        valueLabel={`${clipboardItemFontSize}px`}
                        onChange={(e) => {
                            const val = parseInt(e.target.value);
                            setClipboardItemFontSize(val);
                            saveAppSetting('clipboard_item_font_size', String(val));
                        }}
                    />
                </div>

                <div className="setting-item">
                    <LabelWithHint
                        label={t('clipboard_tag_font_size')}
                        hint={t('clipboard_tag_font_size_hint')}
                        hintKey="clipboard_tag_font_size"
                    />
                    <SettingRange
                        aria-label={t('clipboard_tag_font_size')}
                        min={8}
                        max={14}
                        step={1}
                        value={clipboardTagFontSize}
                        valueLabel={`${clipboardTagFontSize}px`}
                        onChange={(e) => {
                            const val = parseInt(e.target.value);
                            setClipboardTagFontSize(val);
                            saveAppSetting('clipboard_tag_font_size', String(val));
                        }}
                    />
                </div>

                <h4 className="settings-section-title">{t('settings_section_background')}</h4>
                <div className="setting-item">
                    <div className="item-label-group">
                        <span className="item-label">{t('custom_background')}</span>
                        {customBackground && (
                            <span className="item-desc settings-file-name">
                                {customBackground.split(/[/\\]/).pop()}
                            </span>
                        )}
                    </div>
                    <div className="settings-action-group">
                        <button
                            type="button"
                            onClick={() => void chooseBackground()}
                            className="settings-action-button settings-action-button--small"
                        >
                            {customBackground ? t('change_background') : t('choose_background')}
                        </button>
                        {customBackground && (
                            <button
                                type="button"
                                onClick={() => {
                                    setCustomBackground('');
                                    saveAppSetting('custom_background', '');
                                }}
                                className="settings-action-button settings-action-button--small settings-action-button--icon"
                                title={t('clear_background')}
                                aria-label={t('clear_background')}
                            >
                                <X size={14} />
                            </button>
                        )}
                    </div>
                </div>

                {customBackground && (
                    <div className="setting-item is-child">
                        <div className="item-label-group">
                            <span className="item-label">{t('background_opacity')}</span>
                        </div>
                        <SettingRange
                            aria-label={t('background_opacity')}
                            min={0}
                            max={100}
                            value={customBackgroundOpacity}
                            valueLabel={`${customBackgroundOpacity}%`}
                            onChange={(e) => {
                                const val = parseInt(e.target.value);
                                setCustomBackgroundOpacity(val);
                                saveAppSetting('custom_background_opacity', String(val));
                            }}
                        />
                    </div>
                )}

                {showSurfaceOpacityControls && (
                    <div className="setting-item">
                        <div className="item-label-group">
                            <span className="item-label">{t('surface_opacity')}</span>
                        </div>
                        <SettingRange
                            aria-label={t('surface_opacity')}
                            min={0}
                            max={100}
                            value={surfaceOpacity}
                            valueLabel={`${surfaceOpacity}%`}
                            onChange={(e) => {
                                const val = parseInt(e.target.value);
                                setSurfaceOpacity(val);
                                saveAppSetting('surface_opacity', String(val));
                            }}
                        />
                    </div>
                )}
            </div>
        )}
    </div>
    );
};

export default AppearanceSettingsGroup;
