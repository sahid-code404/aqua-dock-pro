// Edge reveal, fullscreen policy and window overlap for all dock positions.

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    SignalGroup,
    TimeoutGroup,
    animationsEnabled,
    clamp,
} from '../core/utils.js';
import { addChromeSafe, listAllWindows, monitorInFullscreen } from '../compat/shell.js';
import { rectsOverlap } from '../math/layout.js';
import { travelDurationMs } from '../math/physics.js';

const OVERLAP_TYPES = new Set([
    Meta.WindowType.NORMAL,
    Meta.WindowType.DIALOG,
    Meta.WindowType.MODAL_DIALOG,
    Meta.WindowType.UTILITY,
]);

// A single set of window signals serves every monitor using dodge mode.
// Window signals arrive in bursts during interactive resizes.
export class DodgeWindows {
    constructor() {
        this._docks = new Set();
        this._windows = new Set();
        this._timers = new TimeoutGroup();
        this._changed = () => {
            if (this._timers.has('overlap')) return;
            this._timers.addBeforeRedraw(() => {
                for (const dock of this._docks) dock.evaluate();
            }, 'overlap');
        };
    }

    add(dock) {
        this._docks.add(dock);
        if (this._docks.size !== 1) return;
        global.workspace_manager.connectObject('active-workspace-changed', this._changed, this);
        global.display.connectObject('window-created', (_display, win) => {
            this._track(win);
            this._changed();
        }, this);
        for (const win of listAllWindows()) this._track(win);
    }

    _track(win) {
        if (this._windows.has(win) || !OVERLAP_TYPES.has(win.get_window_type())) return;
        this._windows.add(win);
        win.connectObject(
            'position-changed', this._changed,
            'size-changed', this._changed,
            'workspace-changed', this._changed,
            'notify::minimized', this._changed,
            'notify::skip-taskbar', this._changed,
            'unmanaging', () => {
                win.disconnectObject(this);
                this._windows.delete(win);
                this._changed();
            }, this);
    }

    overlaps(monitorIndex, rect) {
        const workspace = global.workspace_manager.get_active_workspace();
        for (const win of this._windows) {
            if (win.minimized || win.is_skip_taskbar() || win.get_monitor() !== monitorIndex) continue;
            if (!win.is_on_all_workspaces() && win.get_workspace() !== workspace) continue;
            if (rectsOverlap(rect, win.get_frame_rect())) return true;
        }
        return false;
    }

    remove(dock) {
        if (this._docks.delete(dock) && !this._docks.size) this.destroy();
    }

    destroy() {
        this._timers.removeAll();
        global.display.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        for (const win of this._windows) win.disconnectObject(this);
        this._windows.clear();
        this._docks.clear();
    }
}

export class AutohideController {
    constructor({
        monitorIndex,
        dodgeWindows,
        container,
        pillHost = null,
        hitZone = null,
        getConfig,
        getGeom,
        isHoldOpen,
        isMagnifying,
        onVisibilityChange,
        onRevealProgress = null,
        onRevealSettled = null,
    }) {
        this._monitorIndex = monitorIndex;
        this._container = container;
        this._pillHost = pillHost;
        // Both chrome layers follow a single native transition, even on reversal.
        if (pillHost) {
            for (const prop of ['translation-x', 'translation-y', 'opacity'])
                container.bind_property(prop, pillHost, prop, GObject.BindingFlags.SYNC_CREATE);
        }
        this._hitZone = hitZone;
        this._getConfig = getConfig;
        this._getGeom = getGeom;
        this._isHoldOpen = isHoldOpen;
        this._isMagnifying = isMagnifying;
        this._onVisibilityChange = onVisibilityChange;
        this._onRevealProgress = onRevealProgress;
        this._onRevealSettled = onRevealSettled;

        this._signals = new SignalGroup();
        this._dodgeWindows = dodgeWindows;
        this._timers = new TimeoutGroup();

        this._hidden = false;
        this._hovered = false;
        this._deferHideForMag = false;
        this._sliding = false;
        this._revealTrackId = 0;
        this._edgeZone = null;
        this._handle = null;
        this._barrier = null;
        this._pressureBarrier = null;
        this._enabled = false;
    }

    get isHidden() { return this._hidden; }

    configure() {
        const cfg = this._getConfig();
        const mode = cfg.autoHideMode || 'never';

        this._teardownRuntime();

        if (mode === 'never') {
            this._enabled = false;
            const hideForFs = !cfg.revealInFullscreen && monitorInFullscreen(this._monitorIndex);
            this._setHidden(hideForFs, true);
            return;
        }

        this._enabled = true;
        this._buildEdgeActors(cfg);
        this._signals.connect(Main.overview, 'hidden', () => this.evaluate());
        this._signals.connect(global.display, 'in-fullscreen-changed', () => this.evaluate());
        if (mode === 'dodge') this._dodgeWindows.add(this);
        if (cfg.pressureSense) this._setupPressureBarrier(cfg);

        this.evaluate(true);
    }

    updateGeometry() {
        const geom = this._getGeom();
        if (!geom || !this._enabled) return;

        if (this._edgeZone) {
            this._placeEdgeZone(geom);
        }
        if (this._handle) {
            const hr = geom.handleRect;
            this._handle.set_position(hr.x, hr.y);
            this._handle.set_size(hr.w, hr.h);
        }
        this._syncEdgeChrome();
        if (this._getConfig().pressureSense)
            this._setupPressureBarrier(this._getConfig());

        if (this._hidden && !this._container.visible)
            this._snapLayers(geom.hiddenTx, geom.hiddenTy, 0);
        else if (this._hidden && this._sliding &&
            (geom.hiddenTx !== this._targetX || geom.hiddenTy !== this._targetY))
            this._slide(geom.hiddenTx, geom.hiddenTy, 0);
        this.evaluate(false);
    }

    setHovered(hovered) {
        const next = Boolean(hovered);
        if (this._hovered === next) return;
        this._hovered = next;
        if (!this._enabled) return;
        if (next) {
            this._timers.cancel('hide');
            this._timers.cancel('edge-recheck');
            this._deferHideForMag = false;
        } else {
            this.evaluate(false);
        }
    }

    onMagnificationSettled() {
        if (this._deferHideForMag && this._enabled) {
            this._deferHideForMag = false;
            this.evaluate(false);
        }
    }

    revealNow() {
        if (!this._enabled) return;
        this._timers.cancel('hide');
        this._timers.cancel('reveal');
        this._timers.cancel('edge-recheck');
        this._setHidden(false, false);
    }

    setFullscreenHidden(hidden) {
        this._timers.cancel('hide');
        this._timers.cancel('reveal');
        this._timers.cancel('edge-recheck');
        this._setHidden(Boolean(hidden), true);
    }

    _revealFromEdge() {
        const cfg = this._getConfig();
        if (!this._enabled || !this._hidden || this._isButtonDown()) return;
        if (!cfg.revealInFullscreen && monitorInFullscreen(this._monitorIndex)) return;
        this._timers.cancel('hide');
        this._timers.cancel('reveal');
        this._setHidden(false, false);
        // The pointer can touch the edge and leave before the dock appears.
        const grace = Math.max(850, (cfg.hideDelay ?? 250) + 600);
        this._timers.addOnce(grace, () => {
            if (!this._hovered && !this._isHoldOpen())
                this.evaluate(false);
        }, 'edge-recheck');
    }

    _placeEdgeZone(geom) {
        if (!this._edgeZone || !geom) return;
        const r = geom.edgeTriggerRect;
        // Account for the last pixel on fractional displays.
        if (geom.position === 'left') {
            this._edgeZone.set_position(r.x - 2, r.y);
            this._edgeZone.set_size(r.w + 2, r.h);
        } else if (geom.position === 'right') {
            this._edgeZone.set_position(r.x, r.y);
            this._edgeZone.set_size(r.w + 2, r.h);
        } else {
            this._edgeZone.set_position(r.x, r.y);
            this._edgeZone.set_size(r.w, r.h + 2);
        }
    }

    _syncEdgeChrome() {
        const cfg = this._getConfig();
        const fsBlocked = !cfg.revealInFullscreen && monitorInFullscreen(this._monitorIndex);
        const edgeActive = this._hidden && !fsBlocked;
        if (this._edgeZone) {
            this._edgeZone.visible = edgeActive;
            this._edgeZone.reactive = edgeActive;
        }
        if (this._handle) {
            const show = edgeActive && !this._sliding && cfg.showAutohideHandle;
            if (show && !this._handle.visible && animationsEnabled()) {
                this._handle.opacity = 0;
                this._handle.show();
                this._handle.ease({opacity: 255, duration: 110, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            } else if (!show || !animationsEnabled()) {
                this._handle.remove_transition('opacity');
                this._handle.opacity = 255;
                this._handle.visible = show;
            }
        }
        if (this._hidden && this._container && this._container.opacity === 0) {
            this._container.visible = false;
        }
    }

    _buildEdgeActors(cfg) {
        const geom = this._getGeom();
        if (!geom) return;

        // Shell can otherwise show a hidden edge zone over the dock after Overview closes.
        this._edgeZone = new St.Widget({
            name: 'aquaEdgeTrigger',
            reactive: false,
            opacity: 0,
            visible: false,
        });
        this._placeEdgeZone(geom);
        addChromeSafe(this._edgeZone, {
            affectsInputRegion: true,
            trackFullscreen: false,
        });

        const armEdgeReveal = () => {
            if (!this._hidden) return Clutter.EVENT_PROPAGATE;
            const c = this._getConfig();
            if (!c.revealInFullscreen && monitorInFullscreen(this._monitorIndex))
                return Clutter.EVENT_PROPAGATE;
            if (c.pressureSense && this._pressureBarrier)
                return Clutter.EVENT_PROPAGATE;
            if (this._isButtonDown()) return Clutter.EVENT_PROPAGATE;
            const delay = c.revealPressure ?? 150;
            if (delay <= 0) {
                this._revealFromEdge();
            } else if (!this._timers.has('reveal')) {
                this._timers.addOnce(delay, () => {
                    this._revealFromEdge();
                }, 'reveal');
            }
            return Clutter.EVENT_PROPAGATE;
        };
        this._signals.connect(this._edgeZone, 'enter-event', armEdgeReveal);
        this._signals.connect(this._edgeZone, 'motion-event', armEdgeReveal);
        this._signals.connect(this._edgeZone, 'leave-event', () => {
            try {
                const ez = this._edgeZone;
                if (ez?.visible) {
                    const [px, py] = global.get_pointer();
                    if (px >= ez.x && px <= ez.x + ez.width &&
                        py >= ez.y && py <= ez.y + ez.height)
                        return Clutter.EVENT_PROPAGATE;
                }
            } catch {}
            this._timers.cancel('reveal');
            return Clutter.EVENT_PROPAGATE;
        });

        if (cfg.showAutohideHandle) {
            this._handle = new St.Widget({
                name: 'aquaAutohideHandle',
                style_class: 'aqua-autohide-handle',
                reactive: false,
                visible: false,
            });
            const hr = geom.handleRect;
            this._handle.set_position(hr.x, hr.y);
            this._handle.set_size(hr.w, hr.h);
            addChromeSafe(this._handle, {
                affectsInputRegion: false,
                trackFullscreen: false,
            });
        }
        this._syncEdgeChrome();
    }

    _setupPressureBarrier(cfg) {
        this._destroyBarrier();
        const geom = this._getGeom();
        if (!geom || !Meta.Barrier) return;

        const mon = geom.monitor;
        const pr = geom.pillRect;
        const pos = cfg.position || 'bottom';
        let x1, y1, x2, y2, directions;
        // Limit pressure detection to the width of the pill.
        if (pos === 'left') {
            x1 = mon.x; x2 = mon.x;
            y1 = pr.y; y2 = pr.y + pr.h;
            directions = Meta.BarrierDirection.POSITIVE_X;
        } else if (pos === 'right') {
            x1 = mon.x + mon.width; x2 = x1;
            y1 = pr.y; y2 = pr.y + pr.h;
            directions = Meta.BarrierDirection.NEGATIVE_X;
        } else {
            x1 = pr.x; x2 = pr.x + pr.w;
            y1 = mon.y + mon.height; y2 = y1;
            directions = Meta.BarrierDirection.NEGATIVE_Y;
        }

        try {
            const sens = clamp(cfg.pressureSenseSensitivity ?? 0.5, 0, 1);
            const threshold = Math.round(180 - 140 * sens); // 180px (low sens) -> 40px (high sens)
            const timeout = Math.max(400, (cfg.revealPressure ?? 150) + 500);
            this._pressureBarrier = new Layout.PressureBarrier(
                threshold, timeout, Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW
            );
            this._signals.connect(this._pressureBarrier, 'trigger', () => {
                this._revealFromEdge();
            });
            this._barrier = new Meta.Barrier({
                backend: global.backend,
                x1, y1, x2, y2,
                directions,
            });
            this._pressureBarrier.addBarrier(this._barrier);
        } catch {
            this._destroyBarrier();
        }
    }

    _destroyBarrier() {
        if (this._pressureBarrier) {
            if (this._barrier) {
                try { this._pressureBarrier.removeBarrier(this._barrier); } catch {}
            }
            this._signals.disconnectFor(this._pressureBarrier);
            try { this._pressureBarrier.destroy(); } catch {}
            this._pressureBarrier = null;
        }
        if (this._barrier) {
            try { this._barrier.destroy(); } catch {}
            this._barrier = null;
        }
    }

    _isButtonDown() {
        try {
            const [, , mods] = global.get_pointer();
            return Boolean(mods & (
                Clutter.ModifierType.BUTTON1_MASK |
                Clutter.ModifierType.BUTTON2_MASK |
                Clutter.ModifierType.BUTTON3_MASK
            ));
        } catch {
            return false;
        }
    }

    _computeHideState() {
        if (Main.overview.visible) return { wantHide: false };
        const cfg = this._getConfig();
        const inFullscreen = monitorInFullscreen(this._monitorIndex);
        if (inFullscreen && !cfg.revealInFullscreen)
            return { wantHide: true, inFullscreen, forceImmediate: true };
        if (this._hovered || this._isHoldOpen()) return { wantHide: false };
        const rect = this._getGeom()?.pillRect;
        const wantHide = inFullscreen || cfg.autoHideMode === 'always' ||
            (rect && this._dodgeWindows.overlaps(this._monitorIndex, rect));
        return { wantHide, inFullscreen };
    }

    evaluate(immediate = false) {
        if (!this._enabled) return;
        const { wantHide, inFullscreen, forceImmediate } = this._computeHideState();
        if (!wantHide) {
            this._timers.cancel('hide');
            this._deferHideForMag = false;
            this._setHidden(false, immediate);
            return;
        }

        if (forceImmediate) {
            this._hovered = false;
            this._deferHideForMag = false;
            this._timers.cancel('hide');
            this._timers.cancel('reveal');
            this._timers.cancel('edge-recheck');
            this._setHidden(true, true);
            return;
        }

        if (this._hidden) {
            this._syncEdgeChrome();
            return;
        }

        // Let the wave collapse before hiding the dock.
        if (!immediate && !inFullscreen && this._isMagnifying()) {
            this._timers.cancel('hide');
            this._deferHideForMag = true;
            return;
        }

        const delay = immediate ? 0 : (this._getConfig().hideDelay ?? 250);
        if (delay <= 0) {
            this._setHidden(true, immediate);
        } else if (!this._timers.has('hide')) {
            this._timers.addOnce(delay, () => {
                if (this._computeHideState().wantHide) this._setHidden(true, false);
            }, 'hide');
        }
    }

    _disconnectRevealTrack() {
        if (this._revealTrackId && this._container) {
            try { this._container.disconnect(this._revealTrackId); } catch {}
            this._revealTrackId = 0;
        }
    }

    _snapLayers(tx, ty, opacity) {
        this._sliding = false;
        this._container.remove_all_transitions();
        this._container.translation_x = tx;
        this._container.translation_y = ty;
        this._container.opacity = opacity;
        this._container.visible = opacity !== 0;
        if (this._pillHost) this._pillHost.visible = opacity !== 0;
    }

    settleMotion() {
        const geom = this._getGeom();
        if (!geom) return;
        this._disconnectRevealTrack();
        if (this._sliding) {
            this._snapLayers(this._hidden ? geom.hiddenTx : 0, this._hidden ? geom.hiddenTy : 0,
                this._hidden ? 0 : 255);
            if (!this._hidden) this._onRevealSettled?.();
        }
        this._syncEdgeChrome();
    }

    _slide(tx, ty, opacity) {
        const actor = this._container;
        this._targetX = tx;
        this._targetY = ty;
        actor.remove_all_transitions();
        const distance = Math.hypot(tx - actor.translation_x, ty - actor.translation_y);
        actor.ease({
            translation_x: tx,
            translation_y: ty,
            opacity,
            duration: travelDurationMs(distance),
            mode: this._hidden ? Clutter.AnimationMode.EASE_IN_OUT_CUBIC : Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                this._sliding = false;
                this._disconnectRevealTrack();
                if (this._hidden) {
                    actor.hide();
                    this._pillHost?.hide();
                    this._syncEdgeChrome();
                } else {
                    this._onRevealSettled?.();
                }
            },
        });
    }

    _setHidden(hidden, immediate) {
        const geom = this._getGeom();
        if (!geom || !this._container) return;
        if (!hidden && !this._getConfig().revealInFullscreen && monitorInFullscreen(this._monitorIndex))
            hidden = true;
        if (this._hidden === hidden && !immediate) return;
        this._hidden = hidden;
        this._sliding = !immediate && animationsEnabled();

        const tx = hidden ? geom.hiddenTx : 0;
        const ty = hidden ? geom.hiddenTy : 0;
        const opacity = hidden ? 0 : 255;

        this._disconnectRevealTrack();
        // Keep empty space beside the pill click-through.
        if (this._hitZone) {
            this._hitZone.reactive = !hidden;
            this._hitZone.visible = !hidden;
        }
        this._syncEdgeChrome();

        if (!this._sliding) {
            this._snapLayers(tx, ty, opacity);
            this._syncEdgeChrome();
            this._onVisibilityChange?.(hidden);
            return;
        }

        if (!hidden) {
            this._container.visible = true;
            if (this._pillHost) this._pillHost.visible = true;
            if (this._onRevealProgress) {
                const prop = geom.vert ? 'notify::translation-x' : 'notify::translation-y';
                this._revealTrackId = this._container.connect(prop, () => {
                    if (!this._hidden) this._onRevealProgress?.();
                });
            }
        }
        if (this._container.mapped) this._slide(tx, ty, opacity);
        else {
            this._disconnectRevealTrack();
            this._snapLayers(tx, ty, opacity);
            this._syncEdgeChrome();
        }
        this._onVisibilityChange?.(hidden);
    }

    _teardownRuntime() {
        this._enabled = false;
        this._deferHideForMag = false;
        this._disconnectRevealTrack();
        this._timers.removeAll();
        this._signals.disconnectAll();
        this._dodgeWindows.remove(this);
        this._destroyBarrier();

        if (this._edgeZone) {
            try { Main.layoutManager.removeChrome(this._edgeZone); } catch {}
            try { this._edgeZone.destroy(); } catch {}
            this._edgeZone = null;
        }
        if (this._handle) {
            try { Main.layoutManager.removeChrome(this._handle); } catch {}
            try { this._handle.destroy(); } catch {}
            this._handle = null;
        }
    }

    destroy() {
        this._teardownRuntime();
        this._container?.remove_all_transitions();
        this._container = null;
        this._pillHost = null;
        this._hitZone = null;
        this._getConfig = null;
        this._getGeom = null;
        this._isHoldOpen = null;
        this._isMagnifying = null;
        this._onVisibilityChange = null;
        this._onRevealProgress = null;
        this._onRevealSettled = null;
    }
}
