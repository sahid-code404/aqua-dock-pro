// Schema-driven settings snapshot, change classification, and safe migrations.

import GLib from 'gi://GLib';
import { clamp, SignalGroup, TimeoutGroup } from './utils.js';
import { parseCustomItems } from '../services/customItems.js';

export const SETTINGS_VERSION = 2;

// Structural keys require rebuilding dock controllers across monitors.
export const REBUILD_KEYS = new Set([
    'multi-monitor',
    'dock-position',
]);

// Keys that change the ordered list of dock entries without tearing down chrome.
export const ENTRY_KEYS = new Set([
    'isolate-monitors',
    'isolate-workspaces',
    'show-apps-button',
    'apps-button-position',
    'apps-button-icon',
    'apps-button-action',
    'show-trash',
    'show-badges',
    'show-downloads',
    'show-custom-folder',
    'custom-folder-uri',
    'use-folder-metadata-icons',
    'show-custom-dock-items',
    'custom-dock-items',
    'show-mounted-devices',
    'show-removable-devices',
    'show-network-devices',
    'show-fixed-devices',
    'hidden-mounted-devices',
]);

// Keys that change resting dock geometry (icon size, spacing, scale, thickness, alignment).
export const GEOMETRY_KEYS = new Set([
    'icon-size',
    'icon-spacing',
    'dock-scale',
    'auto-shrink-to-fit',
    'edge-margin',
    'dock-alignment',
    'pill-thickness-auto',
    'pill-thickness',
    'interface-text-scale',
]);

// Pill styles do not change icon geometry.
export const STYLE_KEYS = new Set([
    'dock-radius',
    'background-opacity',
    'pill-color',
    'border-color',
    'border-width',
    'blur-effect',
    'high-contrast',
]);

// Per-item indicators and badges.
export const INDICATOR_KEYS = new Set([
    'high-contrast',
    'indicator-style',
    'indicator-size',
    'indicator-color',
    'show-window-count',
    'badge-color',
    'badge-text-color',
    'announce-item-status',
]);

// Magnification keys only relayout when auto-shrink headroom changes resting geometry.
export const MAGNIFICATION_KEYS = new Set([
    'magnification',
    'zoom-range',
    'magnification-curve',
    'hover-lift',
]);

export const AUTOHIDE_KEYS = new Set([
    'auto-hide-mode',
    'hide-delay',
    'reveal-pressure',
    'show-autohide-handle',
    'reveal-in-fullscreen',
    'pressure-sense',
    'pressure-sense-sensitivity',
]);

export const MOTION_KEYS = new Set([
    'animation-smoothness',
    'spring-tension',
    'spring-damping',
    'bounce-height',
    'bounce-decay',
    'reduce-motion',
    'enable-genie-effect',
    'genie-duration',
]);

export const POPUP_KEYS = new Set([
    'reduce-motion',
    'blur-effect',
    'high-contrast',
    'interface-text-scale',
    'launcher-width',
    'launcher-height',
    'launcher-icon-size',
    'launcher-show-suggestions',
    'launcher-blur-effect',
    'launcher-bg-color',
    'launcher-bg-opacity',
    'launcher-text-color',
    'launcher-border-color',
    'launcher-border-width',
    'launcher-radius',
    'launcher-pill-color',
    'launcher-pill-opacity',
    'show-tooltip',
    'tooltip-delay',
    'tooltip-radius',
    'tooltip-bg-color',
    'tooltip-bg-opacity',
    'tooltip-text-color',
    'tooltip-border-color',
    'tooltip-border-width',
    'tooltip-use-menu-theme',
    'tooltip-blur-effect',
    'menu-use-gnome-default',
    'menu-radius',
    'menu-bg-color',
    'menu-bg-opacity',
    'menu-text-color',
    'menu-border-color',
    'menu-border-width',
    'menu-blur-effect',
    'show-previews',
    'preview-delay',
    'preview-size',
    'preview-window-mode',
    'preview-close-buttons',
    'preview-overflow-mode',
    'preview-page-size',
    'preview-keyboard-navigation',
    'preview-window-actions',
    'preview-blur-effect',
    'preview-bg-color',
    'preview-bg-opacity',
    'preview-text-color',
    'preview-border-color',
    'preview-border-width',
    'preview-radius',
    'downloads-view',
    'downloads-max-files',
    'downloads-sort',
    'downloads-pill-color',
    'downloads-bg-opacity',
    'downloads-border-radius',
    'downloads-border-color',
    'downloads-border-width',
    'downloads-blur-effect',
    'downloads-item-color',
    'downloads-item-opacity',
    'downloads-item-radius',
    'downloads-item-border-color',
    'downloads-item-border-width',
    'downloads-item-thumb-color',
    'downloads-item-font-color',
]);

export function migrateSettings(gsettings) {
    if (!gsettings) return;
    let ver = 0;
    try { ver = gsettings.get_int('settings-version'); } catch { return; }
    if (ver >= SETTINGS_VERSION) return;
    try { gsettings.set_int('settings-version', SETTINGS_VERSION); } catch {}
}

/**
 * Derive an immutable-by-convention config object from Gio.Settings.
 */
export function readConfig(s) {
    const scale = clamp(s.get_double('dock-scale'), 0.5, 2.0);
    const rawIcon = clamp(s.get_int('icon-size'), 26, 128);
    const iconSize = Math.max(20, Math.round(rawIcon * scale));
    const iconSpacing = Math.round(clamp(s.get_int('icon-spacing'), 0, 48) * scale);
    const zoomMax = clamp(s.get_double('magnification'), 1.0, 3.5);
    const zoomRange = Math.round(clamp(s.get_int('zoom-range'), 40, 500) * scale);
    const position = s.get_string('dock-position') || 'bottom';
    const vertical = position === 'left' || position === 'right';
    const pillThicknessAuto = s.get_boolean('pill-thickness-auto');
    const padCross = Math.max(8, Math.round(iconSize * 0.22));
    const dockH = pillThicknessAuto
        ? iconSize + padCross * 2
        : Math.max(iconSize + 10, Math.round(clamp(s.get_int('pill-thickness'), 36, 120) * scale));

    return {
        // Placement & geometry
        position,
        vertical,
        alignment: s.get_string('dock-alignment') || 'center',
        edgeMargin: clamp(s.get_int('edge-margin'), 0, 14),
        multiMonitor: s.get_boolean('multi-monitor'),
        isolateMonitors: s.get_boolean('isolate-monitors'),
        isolateWorkspaces: s.get_boolean('isolate-workspaces'),
        dockScale: scale,
        autoShrinkToFit: s.get_boolean('auto-shrink-to-fit'),
        iconSize,
        iconSpacing,
        dockH,
        padCross,
        pillThicknessAuto,
        pillThickness: clamp(s.get_int('pill-thickness'), 36, 120),

        // Pill & Liquid Glass
        blurEffect: s.get_boolean('blur-effect'),
        bgOpacity: clamp(s.get_double('background-opacity'), 0.0, 1.0),
        pillColor: s.get_string('pill-color') || 'rgb(38,38,44)',
        dockRadius: Math.round(clamp(s.get_int('dock-radius'), 0, 40) * scale),
        borderColor: s.get_string('border-color') || 'rgba(255,255,255,0.18)',
        borderWidth: clamp(s.get_int('border-width'), 0, 6),

        // Motion & physics
        zoomMax,
        zoomRange,
        magnificationCurve: clamp(s.get_double('magnification-curve'), 0.5, 5.0),
        hoverLift: Math.round(clamp(s.get_int('hover-lift'), 0, 24) * scale),
        tau: clamp(s.get_int('animation-smoothness'), 5, 300),
        springTension: clamp(s.get_double('spring-tension'), 0.1, 1.0),
        springDamping: clamp(s.get_double('spring-damping'), 0.2, 1.0),
        bounceHeight: Math.round(clamp(s.get_int('bounce-height'), 0, 80) * scale),
        bounceDecay: clamp(s.get_double('bounce-decay'), 0.30, 0.95),
        enableGenieEffect: s.get_boolean('enable-genie-effect'),
        genieDuration: clamp(s.get_int('genie-duration'), 50, 1000),

        // Behavior & autohide
        autoHideMode: s.get_string('auto-hide-mode') || 'dodge',
        hideDelay: clamp(s.get_int('hide-delay'), 0, 2000),
        revealPressure: clamp(s.get_int('reveal-pressure'), 0, 1000),
        showAutohideHandle: s.get_boolean('show-autohide-handle'),
        revealInFullscreen: s.get_boolean('reveal-in-fullscreen'),
        pressureSense: s.get_boolean('pressure-sense'),
        pressureSenseSensitivity: clamp(s.get_double('pressure-sense-sensitivity'), 0.0, 1.0),
        leftClickAction: s.get_string('left-click-action') || 'smart',
        middleClickAction: s.get_string('middle-click-action') || 'new-window',
        scrollAction: s.get_string('scroll-action') || 'minimize-restore',
        clickToMinimize: s.get_boolean('click-to-minimize'),
        dragToOpen: s.get_boolean('drag-to-open'),
        layoutLocked: s.get_boolean('lock-layout'),

        // Dock sections & devices
        showAppsButton: s.get_boolean('show-apps-button'),
        appsButtonPosition: clamp(s.get_int('apps-button-position'), 0, 1000),
        appsButtonIcon: s.get_string('apps-button-icon') || '',
        appsButtonAction: s.get_string('apps-button-action') || 'launcher',
        launcherWidth: clamp(s.get_int('launcher-width'), 480, 1920),
        launcherHeight: clamp(s.get_int('launcher-height'), 360, 1200),
        launcherIconSize: clamp(s.get_int('launcher-icon-size'), 40, 160),
        launcherShowSuggestions: s.get_boolean('launcher-show-suggestions'),
        launcherBlurEffect: s.get_boolean('launcher-blur-effect'),
        launcherBgColor: s.get_string('launcher-bg-color') || 'rgb(38,38,44)',
        launcherBgOpacity: clamp(s.get_double('launcher-bg-opacity'), 0.0, 1.0),
        launcherTextColor: s.get_string('launcher-text-color') || 'rgba(244,244,248,0.96)',
        launcherBorderColor: s.get_string('launcher-border-color') || 'rgba(255,255,255,0.18)',
        launcherBorderWidth: clamp(s.get_int('launcher-border-width'), 0, 6),
        launcherRadius: clamp(s.get_int('launcher-radius'), 0, 40),
        launcherPillColor: s.get_string('launcher-pill-color') || 'rgb(255,255,255)',
        launcherPillOpacity: clamp(s.get_double('launcher-pill-opacity'), 0.0, 1.0),
        showTrash: s.get_boolean('show-trash'),
        showDownloads: s.get_boolean('show-downloads'),
        showCustomFolder: s.get_boolean('show-custom-folder'),
        customFolderUri: s.get_string('custom-folder-uri') || '',
        useFolderMetadataIcons: s.get_boolean('use-folder-metadata-icons'),
        showCustomDockItems: s.get_boolean('show-custom-dock-items'),
        customDockItems: parseCustomItems(s.get_strv('custom-dock-items')),
        showMountedDevices: s.get_boolean('show-mounted-devices'),
        showRemovableDevices: s.get_boolean('show-removable-devices'),
        showNetworkDevices: s.get_boolean('show-network-devices'),
        showFixedDevices: s.get_boolean('show-fixed-devices'),
        hiddenMountedDevices: s.get_strv('hidden-mounted-devices'),

        // Indicators & badges
        indicatorStyle: s.get_string('indicator-style') || 'dot',
        indicatorSize: clamp(s.get_int('indicator-size'), 3, 14),
        indicatorColor: s.get_string('indicator-color') || '#ffffff',
        showWindowCount: s.get_boolean('show-window-count'),
        showBadges: s.get_boolean('show-badges'),
        badgeColor: s.get_string('badge-color') || 'rgba(255,59,48,1.0)',
        badgeTextColor: s.get_string('badge-text-color') || '#ffffff',

        // Tooltip
        showTooltip: s.get_boolean('show-tooltip'),
        tooltipDelay: clamp(s.get_int('tooltip-delay'), 0, 2000),
        tooltipRadius: clamp(s.get_int('tooltip-radius'), 0, 30),
        tooltipBgColor: s.get_string('tooltip-bg-color') || 'rgb(38,38,46)',
        tooltipBgOpacity: clamp(s.get_double('tooltip-bg-opacity'), 0.0, 1.0),
        tooltipTextColor: s.get_string('tooltip-text-color') || '#ffffff',
        tooltipBorderColor: s.get_string('tooltip-border-color') || 'rgba(255,255,255,0.18)',
        tooltipBorderWidth: clamp(s.get_int('tooltip-border-width'), 0, 6),
        tooltipUseMenuTheme: s.get_boolean('tooltip-use-menu-theme'),
        tooltipBlurEffect: s.get_boolean('tooltip-blur-effect'),

        // Context menu
        menuUseGnomeDefault: s.get_boolean('menu-use-gnome-default'),
        menuRadius: clamp(s.get_int('menu-radius'), 0, 30),
        menuBgColor: s.get_string('menu-bg-color') || 'rgb(38,38,46)',
        menuBgOpacity: clamp(s.get_double('menu-bg-opacity'), 0.0, 1.0),
        menuTextColor: s.get_string('menu-text-color') || 'rgba(242,242,247,0.95)',
        menuBorderColor: s.get_string('menu-border-color') || 'rgba(255,255,255,0.18)',
        menuBorderWidth: clamp(s.get_int('menu-border-width'), 0, 6),
        menuBlurEffect: s.get_boolean('menu-blur-effect'),

        // Window previews
        showPreviews: s.get_boolean('show-previews'),
        previewDelay: clamp(s.get_int('preview-delay'), 100, 3000),
        previewSize: clamp(s.get_int('preview-size'), 80, 400),
        previewWindowMode: s.get_string('preview-window-mode') || 'hidden',
        previewCloseButtons: s.get_boolean('preview-close-buttons'),
        previewOverflowMode: s.get_string('preview-overflow-mode') || 'summary',
        previewPageSize: clamp(s.get_int('preview-page-size'), 1, 8),
        previewKeyboardNavigation: s.get_boolean('preview-keyboard-navigation'),
        previewWindowActions: s.get_boolean('preview-window-actions'),
        previewBlurEffect: s.get_boolean('preview-blur-effect'),
        previewBgColor: s.get_string('preview-bg-color') || 'rgb(30,30,38)',
        previewBgOpacity: clamp(s.get_double('preview-bg-opacity'), 0.0, 1.0),
        previewTextColor: s.get_string('preview-text-color') || 'rgba(244,244,248,0.96)',
        previewBorderColor: s.get_string('preview-border-color') || 'rgba(255,255,255,0.18)',
        previewBorderWidth: clamp(s.get_int('preview-border-width'), 0, 6),
        previewRadius: clamp(s.get_int('preview-radius'), 0, 30),

        // Downloads / folder stacks
        downloadsView: s.get_string('downloads-view') || 'fan',
        downloadsMaxFiles: clamp(s.get_int('downloads-max-files'), 3, 11),
        downloadsSort: s.get_string('downloads-sort') || 'newest',
        downloadsPillColor: s.get_string('downloads-pill-color') || 'rgb(38,38,46)',
        downloadsBgOpacity: clamp(s.get_double('downloads-bg-opacity'), 0.0, 1.0),
        downloadsBorderRadius: clamp(s.get_int('downloads-border-radius'), 0, 40),
        downloadsBorderColor: s.get_string('downloads-border-color') || 'rgba(255,255,255,0.18)',
        downloadsBorderWidth: clamp(s.get_int('downloads-border-width'), 0, 6),
        downloadsBlurEffect: s.get_boolean('downloads-blur-effect'),
        downloadsItemColor: s.get_string('downloads-item-color') || 'rgb(38,38,46)',
        downloadsItemOpacity: clamp(s.get_double('downloads-item-opacity'), 0.0, 1.0),
        downloadsItemRadius: clamp(s.get_int('downloads-item-radius'), 0, 28),
        downloadsItemBorderColor: s.get_string('downloads-item-border-color') || 'rgba(255,255,255,0.16)',
        downloadsItemBorderWidth: clamp(s.get_int('downloads-item-border-width'), 0, 6),
        downloadsItemThumbColor: s.get_string('downloads-item-thumb-color') || 'rgba(0,0,0,0)',
        downloadsItemFontColor: s.get_string('downloads-item-font-color') || 'rgb(246,245,244)',

        // Accessibility
        reduceMotion: s.get_boolean('reduce-motion'),
        highContrast: s.get_boolean('high-contrast'),
        interfaceTextScale: clamp(s.get_double('interface-text-scale'), 1.0, 1.6),
        announceItemStatus: s.get_boolean('announce-item-status'),
    };
}

// Apply the first change immediately and coalesce the rest of a settings import
// or reset into a single high-priority idle callback.
export class SettingsStore {
    constructor(gsettings, onChange) {
        this._raw = gsettings;
        this._onChange = onChange;
        this._signals = new SignalGroup();
        this._timers = new TimeoutGroup();
        this._dirtyKeys = new Set();
        this._burstActive = false;

        migrateSettings(this._raw);
        this._config = readConfig(this._raw);

        this._signals.connect(this._raw, 'changed', (_s, key) => {
            if (!key || key === 'settings-version') return;
            this._dirtyKeys.add(key);
            if (!this._burstActive) {
                this._burstActive = true;
                this._flush();
                this._timers.addIdle(() => {
                    this._burstActive = false;
                    if (this._dirtyKeys.size > 0) this._flush();
                }, GLib.PRIORITY_HIGH_IDLE, 'flush-tail');
            }
        });
    }

    get raw() { return this._raw; }
    get config() { return this._config; }

    /**
     * Immediately flush any pending settings changes (used on atomic drag-reorder landing).
     */
    flushNow() {
        this._timers.cancel('flush-tail');
        this._burstActive = false;
        this._flush();
    }

    _flush() {
        const keys = new Set(this._dirtyKeys);
        this._dirtyKeys.clear();
        if (keys.size === 0) return;

        this._config = readConfig(this._raw);
        let rebuild = false;
        let entries = false;
        let geometry = false;
        let style = false;
        let indicators = false;
        let magnification = false;
        let autohide = false;
        let motion = false;
        let popups = false;

        for (const k of keys) {
            if (REBUILD_KEYS.has(k)) rebuild = true;
            if (ENTRY_KEYS.has(k)) entries = true;
            if (GEOMETRY_KEYS.has(k)) geometry = true;
            if (STYLE_KEYS.has(k)) style = true;
            if (INDICATOR_KEYS.has(k)) indicators = true;
            if (MAGNIFICATION_KEYS.has(k)) magnification = true;
            if (AUTOHIDE_KEYS.has(k)) autohide = true;
            if (MOTION_KEYS.has(k)) motion = true;
            if (POPUP_KEYS.has(k)) popups = true;
        }

        this._onChange?.(this._config, {
            keys, rebuild, entries, geometry, style, indicators, magnification, autohide, motion, popups,
        });
    }

    destroy() {
        this._timers.removeAll();
        this._signals.disconnectAll();
        this._dirtyKeys.clear();
        this._burstActive = false;
        this._onChange = null;
        this._raw = null;
    }
}
