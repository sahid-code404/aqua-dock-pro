// GNOME Shell 50 & 51 ABI compatibility boundary.
// All version-specific Shell API differences live exclusively in this file.

import Clutter from 'gi://Clutter';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { hasFullscreenWindowOnMonitor } from '../math/layout.js';

const SHELL_MAJOR = Number.parseInt(Config.PACKAGE_VERSION, 10) || 0;

/**
 * Open a PopupMenu across GNOME Shell 50 (BoxPointer.PopupAnimation enum) and
 * GNOME Shell 51+ ({ animate } options object).
 */
export function openPopupMenu(menu, animate = true) {
    if (!menu) return;
    if (SHELL_MAJOR >= 51) {
        menu.open({ animate: animate !== false });
    } else {
        menu.open(animate === false
            ? BoxPointer.PopupAnimation.NONE
            : BoxPointer.PopupAnimation.FULL);
    }
}

/**
 * Close a PopupMenu across GNOME Shell 50 and 51+.
 */
export function closePopupMenu(menu, animate = true) {
    if (!menu) return;
    if (SHELL_MAJOR >= 51) {
        menu.close({ animate: animate !== false });
    } else {
        menu.close(animate === false
            ? BoxPointer.PopupAnimation.NONE
            : BoxPointer.PopupAnimation.FULL);
    }
}

/**
 * Add an actor to GNOME Shell chrome across Shell 50 (accepts affectsInputRegion)
 * and Shell 51+ (removed affectsInputRegion; Params.parse throws if passed).
 */
function chromeOptions({ affectsStruts = false, affectsInputRegion = true, trackFullscreen = false } = {}) {
    return SHELL_MAJOR >= 51 ? { affectsStruts, trackFullscreen }
        : { affectsStruts, affectsInputRegion, trackFullscreen };
}

export function addChromeSafe(actor, options) {
    Main.layoutManager.addChrome(actor, chromeOptions(options));
}

export function trackChromeSafe(actor, options) {
    Main.layoutManager.trackChrome(actor, chromeOptions(options));
}

/**
 * Resolve the target Clutter.Actor for a Clutter.Event across GNOME Shell 50
 * (`ev.get_source()`) and GNOME Shell 51+ (where `ev.get_source()` returns null
 * in stage `captured-event` handlers and `global.stage.get_event_actor(ev)` must be used).
 */
export function eventTargetActor(ev) {
    if (!ev) return null;
    try {
        const actor = global.stage?.get_event_actor?.(ev);
        if (actor) return actor;
    } catch {}
    try {
        const src = ev.get_source?.();
        if (src) return src;
    } catch {}
    try {
        const [sx, sy] = ev.get_coords();
        return global.stage?.get_actor_at_pos?.(Clutter.PickMode.REACTIVE, sx, sy) ?? null;
    } catch {}
    return null;
}

/**
 * Test whether stage coordinates (sx, sy) fall inside a mapped actor's transformed bounds.
 */
export function actorContainsPoint(actor, sx, sy) {
    if (!actor || !actor.visible) return false;
    try {
        const [ax, ay] = actor.get_transformed_position();
        const [aw, ah] = actor.get_transformed_size();
        return aw > 0 && ah > 0 && sx >= ax && sx <= ax + aw && sy >= ay && sy <= ay + ah;
    } catch {
        return false;
    }
}

export function monitorInFullscreen(monitorIndex) {
    if (monitorIndex == null || monitorIndex < 0) return false;
    try {
        if (typeof global.display?.get_monitor_in_fullscreen === 'function')
            return Boolean(global.display.get_monitor_in_fullscreen(monitorIndex));
    } catch {}
    const mon = Main.layoutManager?.monitors?.[monitorIndex];
    return mon?.inFullscreen ?? mon?.in_fullscreen ??
        hasFullscreenWindowOnMonitor(listAllWindows(), monitorIndex, global.workspace_manager?.get_active_workspace());
}

export function listAllWindows() {
    try {
        if (typeof global.display?.list_all_windows === 'function')
            return global.display.list_all_windows() ?? [];
    } catch {}
    try {
        const ws = global.workspace_manager?.get_active_workspace?.();
        if (ws) return ws.list_windows() ?? [];
    } catch {}
    try {
        return (global.get_window_actors?.() ?? [])
            .map(a => a.meta_window)
            .filter(Boolean);
    } catch {}
    return [];
}

export function overviewDash() {
    return Main.overview?.dash ?? null;
}

/**
 * Safely hide GNOME Shell Overview without throwing
 * `Invalid overview shown transition from HIDDEN to HIDING`.
 */
export function hideOverviewSafe() {
    try {
        if (Main.overview?.visible && Main.overview.visibleTarget !== false)
            Main.overview.hide();
    } catch {}
}

export function messageTray() {
    return Main.messageTray ?? null;
}

export function messageTraySources() {
    const tray = messageTray();
    if (!tray || typeof tray.getSources !== 'function') return null;
    try {
        return tray.getSources() ?? [];
    } catch {
        return null;
    }
}

export function notificationSourceApp(source) {
    return source?.app ?? source?._app ?? null;
}

export function dragSourceApp(source) {
    return source?.app ?? source?._delegate?.app ?? null;
}

export function setDropDelegate(actor, delegate) {
    if (actor) actor._delegate = delegate;
}

export function notifyUser(title, detail = '', isError = false) {
    try {
        if (isError && typeof Main.notifyError === 'function')
            Main.notifyError(title, detail);
        else if (typeof Main.notify === 'function')
            Main.notify(title, detail);
    } catch {}
}
