// Core utilities, deterministic signal/timer lifecycle managers, and motion state.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

const LOG_PREFIX = 'AquaDockPro';

// Active AquaDockPro stage modal counter so DockController can distinguish
// our own popups/menus/drags from external compositor grabs (Desktop Cube, Alt+Tab).
let _activeAquaModals = 0;

export function hasActiveAquaModal() {
    return _activeAquaModals > 0;
}

/**
 * Shared stage-modal & first-click release-swallow controller used by menus,
 * Downloads stacks, Launchpad, and drag sessions (eliminates 3x duplicated logic).
 */
export class ModalSession {
    constructor(timers, context = 'ModalSession') {
        this._timers = timers;
        this._context = context;
        this._grab = null;
        this._swallowId = 0;
    }

    get active() { return Boolean(this._grab); }
    get isSwallowing() { return Boolean(this._swallowId); }

    push(Main) {
        this.cancelSwallow(Main, false);
        if (this._grab) return true;
        try {
            this._grab = Main.pushModal(global.stage, {
                actionMode: Shell.ActionMode.POPUP,
            });
            _activeAquaModals++;
            return true;
        } catch (e) {
            logError(e, `${this._context}.pushModal`);
            this._grab = null;
            return false;
        }
    }

    pop(Main) {
        if (!this._grab) return;
        const grab = this._grab;
        this._grab = null;
        _activeAquaModals = Math.max(0, _activeAquaModals - 1);
        try { Main.popModal(grab); } catch {}
    }

    /**
     * Keep stage modal briefly until paired BUTTON_RELEASE arrives so an outside
     * dismissal click NEVER leaks press or release into underlying windows or dock items.
     */
    swallowRelease(Main, button, isStillOpen = null) {
        if (!this._grab) return;
        this.cancelSwallow(Main, false);
        this._swallowId = global.stage.connect('captured-event', (_s, ev) => {
            if (ev.type() === Clutter.EventType.BUTTON_RELEASE && ev.get_button() === button) {
                this.cancelSwallow(Main, !isStillOpen?.());
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._timers?.addOnce(350, () => this.cancelSwallow(Main, !isStillOpen?.()), 'modal-swallow');
    }

    cancelSwallow(Main, popIfIdle = true) {
        this._timers?.cancel('modal-swallow');
        if (this._swallowId) {
            try { global.stage.disconnect(this._swallowId); } catch {}
            this._swallowId = 0;
        }
        if (popIfIdle) this.pop(Main);
    }

    destroy(Main) {
        this.cancelSwallow(Main, true);
        this.pop(Main);
    }
}

export function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
}

export function logError(error, context = '') {
    const suffix = context ? ` (${context})` : '';
    console.error(`${LOG_PREFIX}${suffix}:`, error);
}

// Own related signal handlers, including short-lived per-workspace subscriptions.
export class SignalGroup {
    constructor() {
        this._entries = [];
    }

    connect(obj, signal, callback) {
        if (!obj || typeof obj.connect !== 'function') return 0;
        const id = obj.connect(signal, callback);
        this._entries.push({ obj, id });
        return id;
    }

    disconnectFor(obj) {
        if (!obj) return;
        for (let i = this._entries.length - 1; i >= 0; i--) {
            if (this._entries[i].obj === obj) {
                const { id } = this._entries[i];
                this._entries.splice(i, 1);
                try { obj.disconnect(id); } catch {}
            }
        }
    }

    disconnectAll() {
        const entries = this._entries;
        this._entries = [];
        for (let i = entries.length - 1; i >= 0; i--) {
            try { entries[i].obj.disconnect(entries[i].id); } catch {}
        }
    }
}

/**
 * Deterministic GLib timeout / idle / Meta.Later owner with named-key replacement.
 */
export class TimeoutGroup {
    constructor() {
        this._pending = new Map();
    }

    // Named callbacks replace earlier work, even when the compositor is absent
    // and a before-redraw request falls back to a GLib idle.
    _schedule(key, fn, start, laters = null) {
        if (key !== null) this.cancel(key);
        const callback = () => {
            this._pending.delete(key);
            fn();
            return GLib.SOURCE_REMOVE;
        };
        key ??= callback;
        const id = start(callback);
        this._pending.set(key, { id, laters });
        return id;
    }

    addOnce(ms, fn, key = null) {
        return this._schedule(key, fn, callback =>
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(0, Math.round(ms)), callback));
    }

    addIdle(fn, priority = GLib.PRIORITY_DEFAULT_IDLE, key = null) {
        return this._schedule(key, fn, callback => GLib.idle_add(priority, callback));
    }

    addBeforeRedraw(fn, key = null) {
        const laters = globalThis.global?.compositor?.get_laters?.();
        if (!laters) return this.addIdle(fn, GLib.PRIORITY_HIGH_IDLE, key);
        return this._schedule(key, fn, callback => laters.add(Meta.LaterType.BEFORE_REDRAW, callback), laters);
    }

    has(key) {
        return this._pending.has(key);
    }

    cancel(key) {
        const source = this._pending.get(key);
        if (!source) return;
        this._pending.delete(key);
        if (source.laters) source.laters.remove(source.id);
        else GLib.source_remove(source.id);
    }

    removeAll() {
        for (const key of this._pending.keys()) this.cancel(key);
    }
}

// The extension refreshes this on settings notifications. A frame doesn't
// have to cross into GObject to decide whether to animate.
let _animate = true;

export function setReduceMotionOverride(reduced) {
    const settings = St.Settings.get();
    _animate = !reduced && settings.enable_animations &&
        (St.ReducedMotion?.REDUCE === undefined || settings.reduced_motion !== St.ReducedMotion.REDUCE);
}

export function animationsEnabled() {
    return _animate;
}

export function syncMotionStyle(actor) {
    if (_animate) actor.add_style_class_name('aqua-motion');
    else actor.remove_style_class_name('aqua-motion');
}

export function resetRuntimeState() {
    _animate = true;
    _activeAquaModals = 0;
}

// ---------------------------------------------------------------------------
// App & Window Helpers
// ---------------------------------------------------------------------------
export function sameIcon(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    try {
        if (typeof a.equal === 'function') return a.equal(b);
    } catch {}
    return false;
}

export function getFocusedAppSafe() {
    try {
        return Shell.WindowTracker.get_default()?.focus_app ?? null;
    } catch {
        return null;
    }
}

function appWindows(app) {
    if (!app || typeof app.get_windows !== 'function') return [];
    try {
        return app.get_windows().filter(w => {
            if (!w) return false;
            try { return !w.is_skip_taskbar(); } catch { return true; }
        });
    } catch {
        return [];
    }
}

function filterWindows(windows, { isolateWorkspaces = false, isolateMonitors = false, monitorIndex = -1 } = {}) {
    if (!windows?.length) return [];
    let activeWs = null;
    if (isolateWorkspaces) {
        try { activeWs = global.workspace_manager?.get_active_workspace?.() ?? null; } catch {}
    }
    return windows.filter(win => {
        if (!win) return false;
        if (isolateMonitors && monitorIndex >= 0) {
            try { if (win.get_monitor() !== monitorIndex) return false; } catch {}
        }
        if (activeWs) {
            try {
                if (!win.is_on_all_workspaces() && win.get_workspace() !== activeWs)
                    return false;
            } catch {}
        }
        return true;
    });
}

export function appWindowsForConfig(app, cfg, monitorIndex = -1) {
    return filterWindows(appWindows(app), {
        isolateWorkspaces: Boolean(cfg?.isolateWorkspaces),
        isolateMonitors: Boolean(cfg?.isolateMonitors),
        monitorIndex,
    });
}

const ALLOWED_URI_SCHEMES = new Set(['file', 'http', 'https', 'trash', 'sftp', 'smb', 'ftp', 'mtp', 'afc', 'gphoto2', 'dav', 'davs']);

export function isSafeUri(uri) {
    if (typeof uri !== 'string' || !uri.trim()) return false;
    if (/[\r\n\0]/.test(uri)) return false;
    const match = uri.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
    if (!match) return false;
    return ALLOWED_URI_SCHEMES.has(match[1].toLowerCase());
}

export function launchUri(uri) {
    if (!isSafeUri(uri)) return false;
    try {
        const ctx = globalThis.global?.create_app_launch_context?.(0, -1) ?? null;
        Gio.AppInfo.launch_default_for_uri_async(uri, ctx, null, (_src, res) => {
            try { Gio.AppInfo.launch_default_for_uri_finish(res); }
            catch (e) { logError(e, `launchUri ${uri}`); }
        });
        return true;
    } catch (e) {
        logError(e, `launchUri ${uri}`);
        return false;
    }
}

const RGBA_RE = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i;
const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/**
 * Parse CSS rgba/rgb/#hex into normalized [r01, g01, b01, alpha] components.
 */
export function parseRgbaUnit(colorStr, overrideAlpha = null) {
    const s = String(colorStr || '').trim();
    const rgba = s.match(RGBA_RE);
    if (rgba) {
        const a = overrideAlpha !== null ? clamp(Number(overrideAlpha) || 0, 0, 1)
            : (rgba[4] !== undefined ? clamp(Number(rgba[4]) || 0, 0, 1) : 1);
        return [
            clamp(Number(rgba[1]) || 0, 0, 255) / 255,
            clamp(Number(rgba[2]) || 0, 0, 255) / 255,
            clamp(Number(rgba[3]) || 0, 0, 255) / 255,
            a,
        ];
    }
    const hex = s.match(HEX_RE);
    if (hex) {
        let h = hex[1];
        if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
        const origA = h.length === 8 ? Number.parseInt(h.slice(6, 8), 16) / 255 : 1;
        const a = overrideAlpha !== null ? clamp(Number(overrideAlpha) || 0, 0, 1) : origA;
        return [
            Number.parseInt(h.slice(0, 2), 16) / 255,
            Number.parseInt(h.slice(2, 4), 16) / 255,
            Number.parseInt(h.slice(4, 6), 16) / 255,
            a,
        ];
    }
    const a = overrideAlpha !== null ? clamp(Number(overrideAlpha) || 0, 0, 1) : 0.78;
    return [38 / 255, 38 / 255, 46 / 255, a];
}

/**
 * Parse CSS rgba/rgb/#hex into { r, g, b, a } and re-emit with updated alpha [0..1].
 */
export function applyAlpha(colorStr, alpha) {
    const a = clamp(Number(alpha) || 0, 0, 1);
    if (a <= 0.0005) return 'transparent';
    const s = String(colorStr || '').trim();
    const rgba = s.match(RGBA_RE);
    if (rgba)
        return `rgba(${Math.round(rgba[1])},${Math.round(rgba[2])},${Math.round(rgba[3])},${a.toFixed(3)})`;
    const hex = s.match(HEX_RE);
    if (hex) {
        let h = hex[1];
        if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
        const r = Number.parseInt(h.slice(0, 2), 16);
        const g = Number.parseInt(h.slice(2, 4), 16);
        const b = Number.parseInt(h.slice(4, 6), 16);
        return `rgba(${r},${g},${b},${a.toFixed(3)})`;
    }
    return `rgba(38,38,46,${a.toFixed(3)})`;
}
