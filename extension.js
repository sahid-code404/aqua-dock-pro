// Share application, file and window state across the per-monitor docks.

import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { hideOverviewSafe, monitorInFullscreen } from './compat/shell.js';
import { bindTranslations, resetTranslations } from './core/i18n.js';
import { SettingsStore } from './core/settings.js';
import {
    TimeoutGroup,
    logError,
    resetRuntimeState,
    setReduceMotionOverride,
} from './core/utils.js';

import { AppTracker } from './services/appTracker.js';
import {
    DownloadsWatcher,
    downloadsUri,
    invalidateFolderCache,
    clearFileCaches,
} from './services/fileService.js';
import { cancelMountedDeviceOperations } from './services/mountedDevices.js';
import { NotificationService } from './services/notifications.js';

import { DodgeWindows } from './dock/autohide.js';
import { DockController } from './dock/dockController.js';
import { DownloadsStackController } from './downloads/downloadsStack.js';
import { AppLauncher } from './ui/appLauncher.js';

const FOCUS_SHORTCUT_KEY = 'focus-dock-shortcut';

export default class AquaDockProExtension extends Extension {
    enable() {
        bindTranslations(msg => this.gettext(msg), (s, p, n) => this.ngettext(s, p, n));

        this._timers = new TimeoutGroup();
        this._dodgeWindows = new DodgeWindows();
        this._docks = [];
        this._keybindingActive = false;
        this._overlayKeyId = 0;
        this._blockedOverlayIds = [];

        this._settings = new SettingsStore(
            this.getSettings(),
            (cfg, change) => this._onSettingsChanged(cfg, change)
        );
        setReduceMotionOverride(this._settings.config.reduceMotion);
        const motionChanged = () => this._onSettingsChanged(this._settings.config, {
            keys: new Set(['reduce-motion']), motion: true, popups: true,
        });
        const st = St.Settings.get();
        st.connectObject('notify::enable-animations', motionChanged, this);
        if ('reduced_motion' in st)
            st.connectObject('notify::reduced-motion', motionChanged, this);

        this._notifications = new NotificationService(
            () => {
                if (this._settings.config.showBadges) this._appTracker?.scheduleNotify(false);
            },
            appId => {
                for (const d of this._docks) d.bounceApp(appId, 'attention');
            }
        );
        this._appTracker = new AppTracker({
            getConfig: () => this._settings.config,
            onTrashFull: () => {
                for (const dock of this._docks) dock.bounceTrash();
            },
            notifications: this._notifications,
            onChange: structural => {
                for (const d of this._docks) d.syncEntries(structural);
            },
        });
        this._downloadsStack = new DownloadsStackController({
            getConfig: () => this._settings.config,
            onVisibilityChange: (open, host, phase = open ? 'open' : 'closed') =>
                host?.onStackVisibilityChanged?.(open, phase),
            onSwitchDockMenu: (sx, sy, host) => {
                if (host?.switchMenuFromStack?.(sx, sy)) return true;
                for (const d of this._docks) {
                    if (d !== host && d.switchMenuFromStack?.(sx, sy)) return true;
                }
                return false;
            },
        });
        this._syncDownloadsWatcher(this._settings.config);
        this._launcher = new AppLauncher(
            () => this._settings.config,
            () => this._docks,
            () => this._settings.raw,
            () => {
                try { this.openPreferences(); }
                catch (e) { logError(e, 'openPreferences'); }
            }
        );

        Main.layoutManager.connectObject('monitors-changed', () => {
            this._timers.addOnce(120, () => this._rebuildDocks(), 'monitors');
        }, this);
        if (global.display) {
            global.display.connectObject('in-fullscreen-changed', () => {
                for (const d of this._docks) {
                    const fs = monitorInFullscreen(d.monitorIndex);
                    if (fs && !this._settings?.config?.revealInFullscreen) {
                        if (this._downloadsStack?.isOpenOrClosing &&
                            (this._downloadsStack.monitorIndex < 0 || this._downloadsStack.monitorIndex === d.monitorIndex))
                            this._downloadsStack.close(true);
                        if (this._launcher?.isOpen &&
                            (this._launcher.monitorIndex < 0 || this._launcher.monitorIndex === d.monitorIndex))
                            this._launcher.close(true);
                    }
                    d.onFullscreenChanged?.(fs);
                }
            }, this);
        }
        this._settings.raw.connectObject(`changed::${FOCUS_SHORTCUT_KEY}`, () => {
            this._syncKeybinding();
        }, this);
        if (Main.sessionMode) {
            Main.sessionMode.connectObject('updated', () => {
                if (this._overlayKeyId && this._settings?.config?.appsButtonAction === 'launcher') {
                    try {
                        Main.wm.allowKeybinding(
                            'overlay-key',
                            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP
                        );
                    } catch {}
                }
            }, this);
        }

        this._rebuildDocks();
        this._syncKeybinding();
        this._syncOverlayKeyOverride();
        this._launcher.warmCatalog();
    }

    _syncDownloadsWatcher(cfg) {
        const uri = downloadsUri();
        const watch = cfg.showDownloads || (cfg.showCustomFolder && cfg.customFolderUri === uri) ||
            (cfg.showCustomDockItems && cfg.customDockItems.some(item => item.type === 'folder' && item.uri === uri));
        if (!watch) {
            this._downloadsWatcher?.destroy();
            this._downloadsWatcher = null;
            return;
        }
        if (this._downloadsWatcher) return;
        // Files may have changed while the icon and its monitor were disabled.
        invalidateFolderCache(uri);
        this._downloadsWatcher = new DownloadsWatcher(
            file => this._downloadsStack.playArrival(file, this._docks),
            () => {
                for (const dock of this._docks) dock.refreshFolderStacks(null, uri);
                this._downloadsStack.refreshIfShowingDownloads();
            }
        );
    }

    _monitorIndices() {
        const monitors = Main.layoutManager?.monitors ?? [];
        if (monitors.length === 0) return [];
        const primary = Main.layoutManager.primaryIndex ?? 0;
        if (!this._settings.config.multiMonitor) return [primary];
        const out = [primary];
        for (let i = 0; i < monitors.length; i++) {
            if (i !== primary) out.push(i);
        }
        return out;
    }

    _destroyDocks() {
        this._launcher?.close(true);
        this._downloadsStack?.close(true);
        const docks = this._docks;
        this._docks = [];
        for (const dock of docks) {
            try { dock.destroy(); }
            catch (e) { logError(e, 'dock.destroy'); }
        }
    }

    _rebuildDocks() {
        // Always tear down previous docks BEFORE constructing replacements
        // so there are never duplicate chrome/barriers/dash hooks live at once.
        this._destroyDocks();

        const indices = this._monitorIndices();
        for (let i = 0; i < indices.length; i++) {
            const monitorIndex = indices[i];
            try {
                const dock = new DockController({
                    monitorIndex,
                    manageDash: i === 0,
                    getConfig: () => this._settings.config,
                    getSettingsRaw: () => this._settings.raw,
                    onFlushSettings: () => this._settings.flushNow(),
                    appTracker: this._appTracker,
                    dodgeWindows: this._dodgeWindows,
                    onToggleLauncher: monIdx => {
                        this._downloadsStack?.close(true);
                        this._launcher?.toggle(monIdx);
                    },
                    onOpenFolderStack: opts => {
                        this._launcher?.close(true);
                        this._downloadsStack?.open(opts);
                    },
                    onDockAnchorMoved: ctrl => {
                        this._downloadsStack?.syncWithHost(ctrl);
                    },
                    isStackOpen: () => Boolean(this._downloadsStack?.isOpen),
                    isStackHolding: () => Boolean(this._downloadsStack?.isOpenOrClosing),
                });
                this._docks.push(dock);
            } catch (e) {
                logError(e, `build dock monitor ${monitorIndex}`);
            }
        }
    }

    _onSettingsChanged(cfg, change) {
        if (change.keys.has('reduce-motion')) setReduceMotionOverride(cfg.reduceMotion);
        if (change.entries) this._syncDownloadsWatcher(cfg);
        if (change.keys?.has('apps-button-action'))
            this._syncOverlayKeyOverride();

        if (change.rebuild) {
            this._rebuildDocks();
            return;
        }
        for (const dock of this._docks)
            dock.applySettings(cfg, change);
        if (change.popups) {
            this._launcher?.applySettings();
            this._downloadsStack?.applySettings(cfg, change);
        }
    }

    // Handle the standalone Super key while preserving system shortcuts.
    _syncOverlayKeyOverride() {
        const wantLauncher = this._settings?.config?.appsButtonAction === 'launcher';
        if (wantLauncher)
            this._installOverlayKeyOverride();
        else
            this._restoreOverlayKeyOverride();
    }

    _installOverlayKeyOverride() {
        if (this._overlayKeyId || !global.display) return;
        try {
            const sigId = GObject.signal_lookup('overlay-key', global.display.constructor.$gtype);
            const mask = GObject.SignalMatchType.ID | GObject.SignalMatchType.UNBLOCKED;
            for (let guard = 0; guard < 16; guard++) {
                const hid = GObject.signal_handler_find(global.display, mask, sigId, 0, null, null, null);
                if (!hid) break;
                GObject.signal_handler_block(global.display, hid);
                this._blockedOverlayIds.push(hid);
            }
            this._overlayKeyId = global.display.connect('overlay-key', () => this._onOverlayKey());
            Main.wm.allowKeybinding(
                'overlay-key',
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP
            );
        } catch (e) {
            logError(e, 'installOverlayKeyOverride');
            this._restoreOverlayKeyOverride();
        }
    }

    _restoreOverlayKeyOverride() {
        if (this._overlayKeyId && global.display) {
            try { global.display.disconnect(this._overlayKeyId); } catch {}
            this._overlayKeyId = 0;
            try {
                Main.wm.allowKeybinding(
                    'overlay-key',
                    Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW
                );
            } catch {}
        }
        if (this._blockedOverlayIds.length > 0 && global.display) {
            for (const hid of this._blockedOverlayIds) {
                try {
                    if (GObject.signal_handler_is_connected(global.display, hid))
                        GObject.signal_handler_unblock(global.display, hid);
                } catch {}
            }
            this._blockedOverlayIds = [];
        }
    }

    _onOverlayKey() {
        this._downloadsStack?.close(true);
        for (const d of this._docks) d._menu?.close?.(true);
        if (Main.overview?.visible) {
            hideOverviewSafe();
            return;
        }
        let monIdx = Main.layoutManager?.primaryIndex ?? 0;
        try {
            const cur = global.display?.get_current_monitor?.();
            if (Number.isInteger(cur) && cur >= 0) monIdx = cur;
        } catch {}
        this._launcher?.toggle(monIdx);
    }

    _syncKeybinding() {
        this._removeKeybinding();
        let binding = [];
        try { binding = this._settings.raw.get_strv(FOCUS_SHORTCUT_KEY); } catch {}
        if (!binding || binding.length === 0 || !binding[0]) return;

        try {
            Main.wm.addKeybinding(
                FOCUS_SHORTCUT_KEY,
                this._settings.raw,
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                () => this._focusActiveDock()
            );
            this._keybindingActive = true;
        } catch (e) {
            logError(e, 'addKeybinding');
        }
    }

    _removeKeybinding() {
        if (!this._keybindingActive) return;
        this._keybindingActive = false;
        try { Main.wm.removeKeybinding(FOCUS_SHORTCUT_KEY); } catch {}
    }

    _focusActiveDock() {
        if (this._docks.length === 0) return;
        let targetMon = -1;
        try {
            const focusWin = global.display?.get_focus_window?.();
            if (focusWin) targetMon = focusWin.get_monitor();
        } catch {}
        if (targetMon < 0) {
            try { targetMon = global.display?.get_current_monitor?.() ?? -1; } catch {}
        }
        const dock = this._docks.find(d => d.monitorIndex === targetMon) ?? this._docks[0];
        dock?.focusDock();
    }

    disable() {
        this._restoreOverlayKeyOverride();
        this._removeKeybinding();
        this._timers?.removeAll();
        St.Settings.get().disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        global.display.disconnectObject(this);
        this._settings.raw.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);

        // Tear down overlay popups BEFORE docks so close callbacks never touch disposed actors
        this._launcher?.destroy();
        this._launcher = null;
        this._downloadsStack?.destroy();
        this._downloadsStack = null;

        this._destroyDocks();

        this._dodgeWindows.destroy();
        this._dodgeWindows = null;
        this._downloadsWatcher?.destroy();
        this._downloadsWatcher = null;
        this._appTracker?.destroy();
        this._appTracker = null;
        this._notifications?.destroy();
        this._notifications = null;
        this._settings?.destroy();
        this._settings = null;

        cancelMountedDeviceOperations();
        clearFileCaches();
        resetRuntimeState();
        resetTranslations();

        this._timers = null;
    }
}
