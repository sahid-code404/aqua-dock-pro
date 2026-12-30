// Shared event-driven application & dock entry tracker.
// Owned as a single instance by ExtensionManager and shared across all monitors.

import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';

import { _ } from '../core/i18n.js';
import {
    SignalGroup,
    TimeoutGroup,
    appWindowsForConfig,
    clamp,
} from '../core/utils.js';
import {
    downloadsUri,
    getCachedFileIcon,
    getCachedThemedIcon,
    LocationResolver,
    TrashMonitor,
} from './fileService.js';
import { MountedDeviceStore } from './mountedDevices.js';

export class AppTracker {
    constructor({ getConfig, onTrashFull, notifications, onChange }) {
        this._getConfig = getConfig;
        this._onTrashFull = onTrashFull;
        this._mountedDevices = null;
        this._trashMonitor = null;
        this._notifications = notifications;
        this._onChange = onChange;

        this._signals = new SignalGroup();
        this._timers = new TimeoutGroup();
        this._workspace = null;
        this._pendingStructural = null;
        this._appIconCache = new WeakMap();
        this._locationResolver = new LocationResolver(() => this.scheduleNotify());

        this._appSystem = Shell.AppSystem.get_default();
        this._favorites = AppFavorites.getAppFavorites();

        this._signals.connect(this._favorites, 'changed', () => this.scheduleNotify());
        this._signals.connect(this._appSystem, 'app-state-changed', () => this.scheduleNotify());
        this._signals.connect(Shell.WindowTracker.get_default(), 'tracked-windows-changed',
            () => this.scheduleNotify());
        this._signals.connect(this._appSystem, 'installed-changed', () => {
            this._appIconCache = new WeakMap();
            this.scheduleNotify();
        });

        this._signals.connect(global.workspace_manager, 'active-workspace-changed', () => {
            if (this._getConfig().isolateWorkspaces) this.scheduleNotify();
        });
        this._signals.connect(global.display, 'window-entered-monitor', () => {
            if (this._getConfig().isolateMonitors) this.scheduleNotify();
        });
    }

    // Shell tracks window creation and removal. Workspace moves only affect the
    // dock when they cross the current workspace and isolation is enabled.
    _watchWorkspace(isolate) {
        const workspace = isolate ? global.workspace_manager.get_active_workspace() : null;
        if (workspace === this._workspace) return;
        this._signals.disconnectFor(this._workspace);
        this._workspace = workspace;
        if (!workspace) return;
        const changed = () => this.scheduleNotify();
        this._signals.connect(workspace, 'window-added', changed);
        this._signals.connect(workspace, 'window-removed', changed);
    }

    scheduleNotify(structural = true) {
        if (this._pendingStructural !== null) {
            this._pendingStructural ||= structural;
            return;
        }
        this._pendingStructural = structural;
        this._timers.addBeforeRedraw(() => {
            const pending = this._pendingStructural;
            this._pendingStructural = null;
            this._onChange?.(pending);
        });
    }

    _iconForApp(app) {
        let icon = this._appIconCache.get(app);
        if (!icon) {
            icon = app.get_icon?.() ?? getCachedThemedIcon('application-x-executable');
            this._appIconCache.set(app, icon);
        }
        return icon;
    }

    _appsButtonIcon(cfg) {
        const custom = cfg.appsButtonIcon?.trim();
        if (custom) {
            if (custom.startsWith('/') || custom.includes('://'))
                return getCachedFileIcon(custom);
            return getCachedThemedIcon(custom);
        }
        return getCachedThemedIcon('view-app-grid-symbolic');
    }

    _locationEntry(key, kind, uri, customName, defaultIconName, cfg) {
        const resolved = uri.startsWith('http://') || uri.startsWith('https://')
            ? null
            : this._locationResolver.peek(uri);
        let fallbackName = customName || uri;
        if (!customName && uri.startsWith('file://')) {
            try { fallbackName = Gio.File.new_for_uri(uri).get_basename() || uri; } catch {}
        }
        const name = customName || resolved?.name || fallbackName;
        const gicon = (kind === 'folder' && cfg.useFolderMetadataIcons && resolved?.gicon)
            ? resolved.gicon
            : (kind === 'location' && resolved?.gicon)
                ? resolved.gicon
                : getCachedThemedIcon(defaultIconName);
        return { key, kind, uri, name, gicon };
    }

    // Share file monitors between docks and release them when their icons go away.
    _watchDevices({showMountedDevices, showTrash}) {
        if (showMountedDevices) {
            this._mountedDevices ??= new MountedDeviceStore(() => this.scheduleNotify());
        } else if (this._mountedDevices) {
            this._mountedDevices.destroy();
            this._mountedDevices = null;
        }
        if (showTrash) {
            this._trashMonitor ??= new TrashMonitor((_full, becameFull) => {
                this.scheduleNotify(false);
                if (becameFull) this._onTrashFull();
            });
        } else if (this._trashMonitor) {
            this._trashMonitor.destroy();
            this._trashMonitor = null;
        }
    }

    /**
     * Build the ordered entry array for a given monitor index.
     */
    getEntries(monitorIndex) {
        const cfg = this._getConfig();
        this._watchWorkspace(cfg.isolateWorkspaces);
        this._watchDevices(cfg);
        const favIds = new Set();
        const pinnedSection = [];
        const runningSection = [];
        const addApp = (app, pinned) => {
            const id = app.get_id();
            if (pinned) favIds.add(id);
            else if (favIds.has(id)) return;
            const windowCount = appWindowsForConfig(app, cfg, monitorIndex).length;
            if (!pinned && !windowCount) return;
            const section = pinned ? pinnedSection : runningSection;
            section.push({
                key: `app:${id}`,
                kind: 'app',
                app,
                appId: id,
                pinned,
                name: app.get_name(),
                gicon: this._iconForApp(app),
                windowCount,
                running: windowCount > 0 || (!cfg.isolateMonitors && !cfg.isolateWorkspaces &&
                    app.state === Shell.AppState.RUNNING),
                badgeCount: cfg.showBadges ? (this._notifications?.getCount(id) ?? 0) : 0,
            });
        };
        for (const app of this._favorites.getFavorites()) addApp(app, true);
        for (const app of this._appSystem.get_running()) addApp(app, false);

        if (cfg.showAppsButton) {
            const pos = clamp(cfg.appsButtonPosition ?? 0, 0, pinnedSection.length);
            pinnedSection.splice(pos, 0, {
                key: 'apps',
                kind: 'apps',
                name: _('Applications'),
                gicon: this._appsButtonIcon(cfg),
            });
        }

        // System / folders / custom items / mounts / Trash
        const systemSection = [];
        if (cfg.showDownloads) {
            const dlUri = downloadsUri();
            const resolved = cfg.useFolderMetadataIcons ? this._locationResolver.peek(dlUri) : null;
            systemSection.push({
                key: 'downloads',
                kind: 'downloads',
                uri: dlUri,
                name: _('Downloads'),
                gicon: resolved?.gicon ?? getCachedThemedIcon('folder-download'),
                stackIcon: !cfg.useFolderMetadataIcons,
            });
        }

        if (cfg.showCustomFolder && cfg.customFolderUri) {
            const entry = this._locationEntry(
                `folder:${cfg.customFolderUri}`,
                'folder',
                cfg.customFolderUri,
                '',
                'folder',
                cfg
            );
            entry.stackIcon = !cfg.useFolderMetadataIcons;
            systemSection.push(entry);
        }

        if (cfg.showCustomDockItems && cfg.customDockItems.length > 0) {
            for (const item of cfg.customDockItems) {
                if (item.type === 'separator') {
                    systemSection.push({ key: `custom:sep:${item.id}`, kind: 'separator' });
                } else if (item.type === 'spacer') {
                    systemSection.push({ key: `custom:spc:${item.id}`, kind: 'spacer' });
                } else if (item.type === 'folder') {
                    const entry = this._locationEntry(
                        `custom:${item.id}`, 'folder', item.uri, item.name, 'folder', cfg
                    );
                    entry.stackIcon = !cfg.useFolderMetadataIcons;
                    systemSection.push(entry);
                } else {
                    const iconName = item.type === 'url' ? 'web-browser' : 'text-x-generic';
                    systemSection.push(this._locationEntry(
                        `custom:${item.id}`, 'location', item.uri, item.name, iconName, cfg
                    ));
                }
            }
        }

        if (cfg.showMountedDevices && this._mountedDevices)
            systemSection.push(...this._mountedDevices.getEntries(cfg));

        if (cfg.showTrash) {
            const full = Boolean(this._trashMonitor?.isFull);
            systemSection.push({
                key: 'trash',
                kind: 'trash',
                uri: 'trash:///',
                name: _('Trash'),
                gicon: getCachedThemedIcon(full ? 'user-trash-full' : 'user-trash'),
                trashFull: full,
            });
        }

        const entries = pinnedSection;
        if (pinnedSection.length > 0 && runningSection.length > 0)
            entries.push({ key: 'sep:running', kind: 'separator' });
        entries.push(...runningSection);
        if (entries.length > 0 && systemSection.length > 0)
            entries.push({ key: 'sep:system', kind: 'separator' });
        entries.push(...systemSection);
        return entries;
    }

    destroy() {
        this._timers.removeAll();
        this._signals.disconnectAll();
        this._workspace = null;
        this._locationResolver.destroy();
        this._appIconCache = null;
        this._onChange = null;
        this._getConfig = null;
        this._watchDevices({});
        this._onTrashFull = null;
        this._notifications = null;
    }
}
