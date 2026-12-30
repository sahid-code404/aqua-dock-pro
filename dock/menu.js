// Dock menus support click selection and press-drag-release activation.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import { AppMenu } from 'resource:///org/gnome/shell/ui/appMenu.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    actorContainsPoint,
    closePopupMenu,
    eventTargetActor,
    notifyUser,
    openPopupMenu,
} from '../compat/shell.js';
import { setPopupMenuBlur, styleAquaMenuItems, styleMenuSurface, surfaceBlurFlags } from '../core/blur.js';
import { _, format } from '../core/i18n.js';
import {
    ModalSession,
    TimeoutGroup,
    animationsEnabled,
    appWindowsForConfig,
    launchUri,
    logError,
} from '../core/utils.js';
import { downloadsUri, emptyTrash } from '../services/fileService.js';
import { ejectMountedDevice, unmountMountedDevice } from '../services/mountedDevices.js';

const HOLD_RELEASE_MS = 500;
const HOLD_DRAG_PX = 10;

function arrowSideForPosition(pos) {
    if (pos === 'left') return St.Side.LEFT;
    if (pos === 'right') return St.Side.RIGHT;
    return St.Side.BOTTOM;
}

function autostartFileForApp(appId) {
    if (!appId) return null;
    try {
        return Gio.File.new_for_path(
            GLib.build_filenamev([GLib.get_user_config_dir(), 'autostart', appId])
        );
    } catch {
        return null;
    }
}

export class MenuController {
    constructor({
        monitorIndex,
        getConfig,
        getSettingsRaw,
        onOpenLauncher,
        onLaunchApp = null,
        onHoldItem,
        onReleaseHold,
        onSwitchMenuItem = null,
    }) {
        this._monitorIndex = monitorIndex;
        this._getConfig = getConfig;
        this._getSettingsRaw = getSettingsRaw;
        this._onOpenLauncher = onOpenLauncher;
        this._onLaunchApp = onLaunchApp;
        this._onHoldItem = onHoldItem;
        this._onReleaseHold = onReleaseHold;
        this._onSwitchMenuItem = onSwitchMenuItem;

        this._timers = new TimeoutGroup();
        this._modal = new ModalSession(this._timers, 'MenuController');
        this._menu = null;
        this._closing = null;
        this._holdActive = false;
        this._menuCaptureId = 0;
        this._heldPress = null;
        this._autostartCancellable = null;
        this._trashOp = null;
        this._confirmDialog = null;

        this._anchor = null;
        this._anchorBox = new Clutter.ActorBox();
    }

    get isOpen() {
        return Boolean(this._menu?.isOpen);
    }

    applySettings(cfg) {
        const animate = animationsEnabled();
        if (!animate) this._finishClosing();
        if (!this.isOpen || !cfg) return;
        const actor = this._menu.actor;
        if (!actor?.has_style_class_name?.('aqua-menu')) {
            setPopupMenuBlur(actor, surfaceBlurFlags(cfg).menu);
            return;
        }
        if (cfg.highContrast) actor.add_style_class_name('aqua-high-contrast');
        else actor.remove_style_class_name('aqua-high-contrast');
        styleMenuSurface(this._menu, cfg);
        if (!animate) {
            for (const item of this._menu._getMenuItems()) {
                if (item.menu) this._settleSubmenu(item.menu);
            }
        }
    }

    _acquireHold(chipIndex, item, forceGlide = false) {
        this._holdActive = true;
        this._onHoldItem?.(chipIndex, item, forceGlide);
    }

    _releaseHold() {
        if (!this._holdActive) return;
        this._holdActive = false;
        this._onReleaseHold?.();
    }

    _positionAnchor(item, anchorRect, pos = 'bottom') {
        if (!anchorRect) return item;
        // A closing menu keeps its anchor as the new one tracks the moving icon.
        if (!this._anchor) {
            this._anchor = new St.Widget({name: 'aquaMenuAnchor', reactive: false, opacity: 0});
            Main.uiGroup.add_child(this._anchor);
        }
        const gap = 8;
        const rx = Math.round(anchorRect.x + (pos === 'left' ? gap : pos === 'right' ? -gap : 0));
        const ry = Math.round(anchorRect.y + (pos === 'left' || pos === 'right' ? 0 : -gap));
        const rw = Math.max(1, Math.round(anchorRect.w));
        const rh = Math.max(1, Math.round(anchorRect.h));
        const box = this._anchorBox;
        if (this._anchor.has_allocation() && box.x1 === rx && box.y1 === ry &&
            box.x2 === rx + rw && box.y2 === ry + rh) return this._anchor;
        this._anchor.set_position(rx, ry);
        this._anchor.set_size(rw, rh);
        box.init_rect(rx, ry, rw, rh);
        if (this._anchor.mapped) this._anchor.allocate(box);
        this._menu?.actor.queue_relayout();
        return this._anchor;
    }

    repositionAnchor(anchorRect) {
        if (this.isOpen && this._anchor)
            this._positionAnchor(null, anchorRect, this._getConfig().position);
    }

    openFor(item, chipIndex, anchorRect = null, pressInfo = null, forceGlide = false) {
        if (!item?.entry) {
            this.close(true);
            return;
        }
        this._modal.cancelSwallow(Main, false);
        if (this._menu) this._closeCurrent(false, true);

        const cfg = this._getConfig();
        const entry = item.entry;
        const side = arrowSideForPosition(cfg.position);
        const source = this._positionAnchor(item, anchorRect, cfg.position);
        this._heldPress = pressInfo;
        try {
            const native = entry.kind === 'app' && cfg.menuUseGnomeDefault;
            const menu = native
                ? new AppMenu(source, side, {favoritesSection: !cfg.layoutLocked, showSingleWindows: true})
                : new PopupMenu.PopupMenu(source, 0.5, side);
            this._menu = menu;
            if (native) {
                menu.setApp(entry.app);
                setPopupMenuBlur(menu.actor, surfaceBlurFlags(cfg).menu);
            } else {
                menu.actor.name = 'aquaMenu';
                menu.actor.add_style_class_name('aqua-menu');
                menu.actor.add_style_class_name(`aqua-menu-${cfg.position || 'bottom'}`);
                if (cfg.highContrast) menu.actor.add_style_class_name('aqua-high-contrast');
                this._populate(menu, entry, cfg);
                styleAquaMenuItems(menu);
                this._configureSubmenus(menu);
                styleMenuSurface(menu, cfg);
            }
            Main.uiGroup.add_child(menu.actor);
            this._acquireHold(chipIndex, item, forceGlide);

            // Shell emits open-state-changed at the start of the exit. Release
            // input then, but retain the retiring surface until the actual end.
            menu.connect('open-state-changed', (_m, open) => {
                if (!open && this._menu === menu) this._closeCurrent(false, false);
            });
            menu.connect('menu-closed', () => {
                if (this._closing?.menu !== menu) return;
                this._timers.addIdle(() => this._finishClosing(), undefined, 'cleanup');
            });
            this._modal.push(Main);
            this._attachMenuCapture(menu);
            openPopupMenu(menu, animationsEnabled());
            if (!menu.isOpen) this.close(true);
        } catch (e) {
            logError(e, 'openFor');
            this.close(true);
        }
    }

    _settleSubmenu(sub) {
        this._timers.cancel(sub);
        sub.actor.remove_transition('height');
        sub.actor.visible = sub.isOpen;
        sub.actor.set_height(-1);
        sub.box.remove_transition('opacity');
        sub.box.opacity = 255;
        if (sub._arrow) {
            sub._arrow.remove_transition('rotation-angle-z');
            sub._arrow.rotation_angle_z = sub.isOpen
                ? (sub.actor.text_direction === Clutter.TextDirection.RTL ? -90 : 90) : 0;
        }
    }

    _configureSubmenus(menu) {
        for (const item of menu._getMenuItems()) {
            const sub = item.menu;
            if (!sub) continue;
            // Shell starts its own height and arrow transitions after this signal.
            // Retime those transitions together, preserving native scroll policy,
            // keyboard navigation and completion handlers.
            sub.connect('open-state-changed', (_sub, open) => {
                if (this._menu !== menu) return;
                const start = sub.actor.visible ? sub.actor.height : 0;
                this._timers.addBeforeRedraw(() => {
                    if (this._menu !== menu) return;
                    const height = sub.actor.get_transition('height');
                    if (!height || !animationsEnabled()) {
                        this._settleSubmenu(sub);
                        return;
                    }
                    const full = Math.max(1, sub.actor.get_preferred_height(-1)[1], start);
                    const fraction = Math.min(1, start / full);
                    const travel = open ? 1 - fraction : fraction;
                    const duration = Math.round(75 + (open ? 105 : 75) * Math.sqrt(travel));
                    if (open && start > 0) height.set_from(start);
                    for (const t of [height, sub._arrow?.get_transition('rotation-angle-z')]) {
                        if (!t) continue;
                        t.set_duration(duration);
                        t.set_progress_mode(Clutter.AnimationMode.EASE_OUT_CUBIC);
                    }
                    if (open && start < 1) sub.box.opacity = 0;
                    sub.box.ease({
                        opacity: open ? 255 : 0,
                        duration: Math.round(duration * 0.8),
                        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    });
                }, sub);
            });
        }
    }

    _collectActionableItems(menu, out = []) {
        for (const item of menu._getMenuItems()) {
            if (item instanceof PopupMenu.PopupMenuSection) {
                if (item.actor.visible) this._collectActionableItems(item, out);
                continue;
            }
            if (!item.visible || !item.reactive || !item.sensitive ||
                item instanceof PopupMenu.PopupSeparatorMenuItem) continue;
            out.push(item);
            if (item.menu?.isOpen) this._collectActionableItems(item.menu, out);
        }
        return out;
    }

    _attachMenuCapture(menu) {
        this._detachMenuCapture();
        this._menuCaptureId = global.stage.connect('captured-event', (_stage, ev) => {
            if (!this._menu || this._menu !== menu || !menu.isOpen)
                return Clutter.EVENT_PROPAGATE;
            const type = ev.type();

            if (type === Clutter.EventType.KEY_PRESS) {
                const sym = ev.get_key_symbol();
                if (sym === Clutter.KEY_Escape) {
                    const expanded = menu._getMenuItems().find(item => item.menu?.isOpen);
                    if (expanded) {
                        expanded.menu.close();
                        expanded.grab_key_focus();
                    } else {
                        this.close(false);
                    }
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_Super_L || sym === Clutter.KEY_Super_R) {
                    this.close(false);
                    return Clutter.EVENT_PROPAGATE;
                }
                if (sym === Clutter.KEY_Down || sym === Clutter.KEY_Up ||
                    sym === Clutter.KEY_Home || sym === Clutter.KEY_End) {
                    const items = this._collectActionableItems(menu);
                    if (items.length > 0) {
                        const focused = global.stage?.get_key_focus?.();
                        const idx = items.indexOf(focused);
                        const step = sym === Clutter.KEY_Down ? 1 : -1;
                        const next = sym === Clutter.KEY_Home ? 0 : sym === Clutter.KEY_End ? items.length - 1 : idx < 0
                            ? (step > 0 ? 0 : items.length - 1)
                            : (idx + step + items.length) % items.length;
                        items[next].grab_key_focus();
                        return Clutter.EVENT_STOP;
                    }
                }
                if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter || sym === Clutter.KEY_space) {
                    const focused = global.stage?.get_key_focus?.();
                    if (focused && menu.actor.contains(focused) && typeof focused.activate === 'function') {
                        try { focused.activate(ev); } catch {}
                        return Clutter.EVENT_STOP;
                    }
                }
                return Clutter.EVENT_PROPAGATE;
            }

            // A short click retains the menu. A held release selects the row.
            if (type === Clutter.EventType.BUTTON_RELEASE && this._heldPress) {
                if (ev.get_button() !== this._heldPress.button)
                    return Clutter.EVENT_PROPAGATE;
                const hp = this._heldPress;
                this._heldPress = null;
                const [sx, sy] = ev.get_coords();
                const heldMs = (GLib.get_monotonic_time() - hp.timeUs) / 1000;
                const dist = Math.hypot(sx - hp.x, sy - hp.y);
                if (heldMs < HOLD_RELEASE_MS && dist <= HOLD_DRAG_PX)
                    return Clutter.EVENT_STOP;

                const hit = this._collectActionableItems(menu)
                    .find(mi => actorContainsPoint(mi, sx, sy));
                hit?.activate(ev);
                if (!hit?.menu && this._menu === menu) this.close(false);
                return Clutter.EVENT_STOP;
            }

            if (type === Clutter.EventType.BUTTON_PRESS) {
                const [sx, sy] = ev.get_coords();
                const src = eventTargetActor(ev);
                const menuBox = menu.box ?? menu.actor;
                if ((src && menuBox?.contains(src)) || actorContainsPoint(menuBox, sx, sy))
                    return Clutter.EVENT_PROPAGATE;
                if (ev.get_button() === Clutter.BUTTON_SECONDARY && this._onSwitchMenuItem?.(sx, sy))
                    return Clutter.EVENT_STOP;
                this._dismissSwallowingRelease(ev.get_button());
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _dismissSwallowingRelease(button) {
        // Arm before close emits open-state-changed and releases the grab.
        this._modal.swallowRelease(Main, button, () => this.isOpen);
        this.close(false);
    }

    _detachMenuCapture() {
        if (this._menuCaptureId) {
            try { global.stage.disconnect(this._menuCaptureId); } catch {}
            this._menuCaptureId = 0;
        }
    }

    _populate(menu, entry, cfg) {
        const raw = this._getSettingsRaw?.();

        if (entry.kind === 'apps') {
            menu.addAction(
                cfg.appsButtonAction === 'overview' ? _('Open GNOME Overview') : _('Open Launchpad'),
                () => {
                    if (cfg.appsButtonAction === 'overview') Main.overview?.showApps?.();
                    else this._onOpenLauncher?.();
                }
            );
            if (raw) {
                menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
                const openAsSub = new PopupMenu.PopupSubMenuMenuItem(_('Open As'));
                for (const [val, label] of [
                    ['launcher', _('Launchpad')],
                    ['overview', _('GNOME Overview')],
                ]) {
                    const mi = openAsSub.menu.addAction(label, () => {
                        try { raw.set_string('apps-button-action', val); } catch {}
                    });
                    mi.setOrnament(cfg.appsButtonAction === val ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
                }
                menu.addMenuItem(openAsSub);

                const optSub = new PopupMenu.PopupSubMenuMenuItem(_('Options'));
                const lockItem = optSub.menu.addAction(_('Lock Dock Layout'), () => {
                    try { raw.set_boolean('lock-layout', !cfg.layoutLocked); } catch {}
                });
                lockItem.setOrnament(cfg.layoutLocked ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
                menu.addMenuItem(optSub);
            }
            return;
        }

        if (entry.kind === 'downloads' || entry.kind === 'folder') {
            const uri = entry.kind === 'downloads' ? downloadsUri() : entry.uri;
            menu.addAction(format(_('Open %s'), entry.name), () => launchUri(uri));

            if (raw) {
                menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
                const viewSub = new PopupMenu.PopupSubMenuMenuItem(_('View Content As'));
                for (const [val, label] of [
                    ['auto', _('Automatic')],
                    ['fan', _('Fan')],
                    ['grid', _('Grid')],
                    ['list', _('List')],
                ]) {
                    const mi = viewSub.menu.addAction(label, () => {
                        try { raw.set_string('downloads-view', val); } catch {}
                    });
                    mi.setOrnament(cfg.downloadsView === val ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
                }
                menu.addMenuItem(viewSub);

                const sortSub = new PopupMenu.PopupSubMenuMenuItem(_('Sort By'));
                for (const [val, label] of [
                    ['newest', _('Date Modified')],
                    ['name', _('Name')],
                    ['type', _('Kind')],
                ]) {
                    const mi = sortSub.menu.addAction(label, () => {
                        try { raw.set_string('downloads-sort', val); } catch {}
                    });
                    mi.setOrnament(cfg.downloadsSort === val ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
                }
                menu.addMenuItem(sortSub);

                const displayLabel = cfg.useFolderMetadataIcons
                    ? _('Display as Stack')
                    : _('Display as Folder');
                menu.addAction(displayLabel, () => {
                    try { raw.set_boolean('use-folder-metadata-icons', !cfg.useFolderMetadataIcons); } catch {}
                });
            }
            return;
        }

        if (entry.kind === 'location') {
            menu.addAction(format(_('Open %s'), entry.name), () => launchUri(entry.uri));
            return;
        }

        if (entry.kind === 'mount') {
            menu.addAction(format(_('Open %s'), entry.name), () => launchUri(entry.uri));
            if (entry.canEject) {
                menu.addAction(format(_('Eject %s'), entry.name), () => {
                    ejectMountedDevice(entry, res => {
                        if (res.busy) notifyUser(entry.name, _('Device is busy.'));
                        else if (!res.ok) notifyUser(entry.name, res.error?.message || _('Could not eject device.'), true);
                        else notifyUser(entry.name, _('Safely ejected.'));
                    });
                });
            } else if (entry.canUnmount) {
                menu.addAction(format(_('Unmount %s'), entry.name), () => {
                    unmountMountedDevice(entry, res => {
                        if (res.busy) notifyUser(entry.name, _('Device is busy.'));
                        else if (!res.ok) notifyUser(entry.name, res.error?.message || _('Could not unmount device.'), true);
                        else notifyUser(entry.name, _('Unmounted.'));
                    });
                });
            }
            return;
        }

        if (entry.kind === 'trash') {
            menu.addAction(_('Open'), () => launchUri('trash:///'));
            const emptyItem = menu.addAction(_('Empty Trash…'), () => this._confirmEmptyTrash());
            emptyItem.setSensitive(Boolean(entry.trashFull));
            return;
        }

        // 1. Open windows (up to 15, active checked)
        // 2. Desktop actions (+ New Window)
        // 3. Options submenu (Keep in Dock, Open at Login, Show in Files, Lock Dock Layout)
        // 4. Open / Show All Windows + Hide/Show + Quit
        if (entry.kind === 'app' && entry.app) {
            const app = entry.app;
            const wins = appWindowsForConfig(app, cfg, this._monitorIndex);
            let hasSection = false;
            const sep = () => {
                if (hasSection) menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
                hasSection = true;
            };

            // 1. Open windows list
            if (wins.length > 0) {
                sep();
                const limit = Math.min(wins.length, 15);
                for (let i = 0; i < limit; i++) {
                    const win = wins[i];
                    const title = (win.get_title?.() || entry.name).slice(0, 48);
                    const wi = menu.addAction(title, () => {
                        try {
                            if (win.minimized) win.unminimize();
                            Main.activateWindow(win);
                        } catch {}
                    });
                    if (win.has_focus?.()) wi.setOrnament(PopupMenu.Ornament.DOT);
                }
            }

            // 2. Desktop actions (deduplicated against New Window)
            const appInfo = app.get_app_info?.();
            const actions = (appInfo?.list_actions?.() ?? []).slice(0, 10);
            const hasNewWin = Boolean(app.can_open_new_window?.());
            if (hasNewWin || actions.length > 0) {
                sep();
                if (hasNewWin) {
                    menu.addAction(_('New Window'), () => {
                        try { app.open_new_window(-1); } catch (e) { logError(e, 'newWindow'); }
                    });
                }
                for (const act of actions) {
                    const lower = act.toLowerCase();
                    if (hasNewWin && (lower === 'new-window' || lower === 'new window' || lower === 'open-new-window'))
                        continue;
                    const label = appInfo.get_action_name?.(act) || act;
                    menu.addAction(label, () => {
                        try { app.launch_action(act, global.get_current_time(), -1); }
                        catch (e) { logError(e, `launch_action ${act}`); }
                    });
                }
            }

            // 3. Exact LiquidNix `Options` submenu
            sep();
            const optSub = new PopupMenu.PopupSubMenuMenuItem(_('Options'));
            const favs = AppFavorites.getAppFavorites();
            const isPinned = Boolean(favs?.isFavorite(entry.appId));
            const keepItem = optSub.menu.addAction(_('Keep in Dock'), () => {
                try {
                    if (isPinned) favs.removeFavorite(entry.appId);
                    else favs.addFavorite(entry.appId);
                } catch (e) { logError(e, 'toggleFavorite'); }
            });
            keepItem.setOrnament(isPinned ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            keepItem.setSensitive(!cfg.layoutLocked);

            // Async `Open at Login` toggle (zero synchronous I/O!)
            const desktopPath = appInfo?.get_filename?.() ?? null;
            const autostartFile = desktopPath ? autostartFileForApp(entry.appId) : null;
            if (autostartFile) {
                let loginEnabled = false;
                const loginItem = optSub.menu.addAction(_('Open at Login'), () => {
                    this._toggleAutostartAsync(autostartFile, desktopPath, loginEnabled);
                });
                loginItem.setOrnament(PopupMenu.Ornament.NONE);

                this._autostartCancellable?.cancel();
                const canc = new Gio.Cancellable();
                this._autostartCancellable = canc;
                autostartFile.query_info_async(
                    'standard::type',
                    Gio.FileQueryInfoFlags.NONE,
                    GLib.PRIORITY_DEFAULT,
                    canc,
                    (f, res) => {
                        try {
                            f.query_info_finish(res);
                            loginEnabled = true;
                            if (!canc.is_cancelled() && loginItem.get_stage?.())
                                loginItem.setOrnament(PopupMenu.Ornament.CHECK);
                        } catch {}
                    }
                );
            }

            if (desktopPath) {
                optSub.menu.addAction(_('Show in Files'), () => {
                    try {
                        const parent = Gio.File.new_for_path(desktopPath).get_parent();
                        if (parent) launchUri(parent.get_uri());
                    } catch (e) { logError(e, 'showInFiles'); }
                });
            }

            if (raw) {
                optSub.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
                const lockItem = optSub.menu.addAction(_('Lock Dock Layout'), () => {
                    try { raw.set_boolean('lock-layout', !cfg.layoutLocked); } catch {}
                });
                lockItem.setOrnament(cfg.layoutLocked ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            }
            menu.addMenuItem(optSub);

            // 4. Bottom Action Group (exact LiquidNix dock.rs:1272-1282)
            sep();
            const openWithBounce = () => {
                if (this._onLaunchApp) this._onLaunchApp(app, entry.key);
                else {
                    try { app.activate(); } catch (e) { logError(e, 'menu open'); }
                }
            };
            if (wins.length === 0 && !entry.running) {
                menu.addAction(_('Open'), openWithBounce);
            } else if (wins.length === 0) {
                menu.addAction(_('Open'), openWithBounce);
                menu.addAction(_('Quit'), () => {
                    try { app.request_quit(); } catch (e) { logError(e, 'quitApp'); }
                });
            } else {
                menu.addAction(_('Show All Windows'), () => {
                    try {
                        for (const w of wins) {
                            if (w.minimized) w.unminimize();
                            w.raise();
                        }
                        Main.activateWindow(wins[0]);
                    } catch (e) { logError(e, 'showAllWindows'); }
                });

                const anyVisible = wins.some(w => !w.minimized);
                menu.addAction(anyVisible ? _('Hide') : _('Show'), () => {
                    try {
                        if (anyVisible) {
                            for (const w of wins) if (!w.minimized) w.minimize();
                        } else {
                            for (const w of wins) w.unminimize();
                            Main.activateWindow(wins[0]);
                        }
                    } catch (e) { logError(e, 'hideShowApp'); }
                });

                menu.addAction(_('Quit'), () => {
                    try {
                        if ((cfg.isolateMonitors || cfg.isolateWorkspaces) && wins.length > 0) {
                            const t = global.get_current_time();
                            for (const w of wins) w.delete(t);
                        } else {
                            app.request_quit();
                        }
                    } catch (e) { logError(e, 'quitApp'); }
                });
            }
        }
    }

    _toggleAutostartAsync(autostartFile, desktopPath, currentlyEnabled) {
        if (currentlyEnabled) {
            autostartFile.delete_async(GLib.PRIORITY_DEFAULT, null, (f, res) => {
                try { f.delete_finish(res); } catch {}
            });
            return;
        }
        const dir = autostartFile.get_parent();
        const copyNow = () => {
            try {
                const src = Gio.File.new_for_path(desktopPath);
                src.copy_async(
                    autostartFile,
                    Gio.FileCopyFlags.OVERWRITE,
                    GLib.PRIORITY_DEFAULT,
                    null,
                    null,
                    (s, res) => {
                        try { s.copy_finish(res); } catch (e) { logError(e, 'autostart copy'); }
                    }
                );
            } catch (e) {
                logError(e, 'autostart');
            }
        };
        if (dir) {
            dir.make_directory_async(GLib.PRIORITY_DEFAULT, null, (d, res) => {
                try { d.make_directory_finish(res); } catch {}
                copyNow();
            });
        } else {
            copyNow();
        }
    }

    _confirmEmptyTrash() {
        if (this._confirmDialog) return;
        const dialog = new ModalDialog.ModalDialog({ styleClass: 'aqua-confirm-dialog' });
        this._confirmDialog = dialog;
        dialog.connect('closed', () => {
            if (this._confirmDialog === dialog) this._confirmDialog = null;
        });

        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'aqua-confirm-box',
        });
        box.add_child(new St.Label({
            text: _('Empty Trash?'),
            style_class: 'aqua-confirm-title',
        }));
        box.add_child(new St.Label({
            text: _('All items in the Trash will be permanently deleted.'),
            style_class: 'aqua-confirm-body',
        }));
        dialog.contentLayout.add_child(box);

        dialog.setButtons([
            {
                label: _('Cancel'),
                action: () => {
                    this._confirmDialog = null;
                    dialog.close();
                },
                key: Clutter.KEY_Escape,
            },
            {
                label: _('Empty Trash'),
                default: true,
                action: () => {
                    this._confirmDialog = null;
                    dialog.close();
                    this._runEmptyTrash();
                },
            },
        ]);
        dialog.open();
    }

    _runEmptyTrash() {
        this._trashOp?.cancel();
        const op = emptyTrash(res => {
            if (this._trashOp === op) this._trashOp = null;
            if (res.cancelled) return;
            if (res.ok) notifyUser(_('Trash Emptied'), _('All items were permanently erased.'));
            else notifyUser(_('Could Not Empty Trash'), res.error?.message || '', true);
        });
        this._trashOp = op;
    }

    close(immediate = false) {
        if (immediate) this._modal.cancelSwallow(Main, true);
        this._closeCurrent(immediate, false);
    }

    _finishClosing() {
        this._timers.cancel('cleanup');
        if (!this._closing) return;
        const {menu, anchor} = this._closing;
        this._closing = null;
        menu.destroy();
        anchor?.destroy();
    }

    _closeCurrent(immediate, switching) {
        this._detachMenuCapture();
        this._heldPress = null;
        this._autostartCancellable?.cancel();
        this._autostartCancellable = null;
        if (!switching && !this._modal.isSwallowing) this._modal.pop(Main);
        const menu = this._menu;
        if (menu || immediate) this._finishClosing();
        if (menu) {
            this._closing = {menu, anchor: this._anchor};
            this._menu = this._anchor = null;
            const animate = !immediate && animationsEnabled() && menu.actor.mapped;
            if (menu.isOpen) closePopupMenu(menu, animate);
            if (immediate) this._finishClosing();
            else if (!animate || !menu.actor.visible)
                this._timers.addIdle(() => this._finishClosing(), undefined, 'cleanup');
        }
        if (!switching) this._releaseHold();
    }

    destroy() {
        this.close(true);
        this._timers.removeAll();
        this._modal.destroy(Main);
        this._trashOp?.cancel();
        this._trashOp = null;
        if (this._confirmDialog) {
            try { this._confirmDialog.close(); } catch {}
            this._confirmDialog = null;
        }
        this._anchor?.destroy();
        this._anchor = null;
        this._onSwitchMenuItem = null;
    }
}
