// One actor-bound frame clock per dock. Geometry changes and independent
// icon bounces share the clock but can be updated separately.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import { animationsEnabled } from '../core/utils.js';
import {
    LAUNCH_HOP_MS,
    ScalarSpring,
    evaluateBounce,
    liquidnixBounceHeight,
    magnificationSpringParams,
    stepSpringArray,
} from '../math/physics.js';
import {
    pickChipIndex,
    solveMacFisheyeLayout,
} from '../math/layout.js';

// Pixel distances settle sooner than unitless scale factors. Use the same
// tolerances for the moving gap, the icons and the glass surrounding them.
function slide(pos, vel, index, target, dt, animate) {
    if (animate)
        return stepSpringArray(pos, vel, index, target, 26, 1, dt, 0.12, 1.5);
    pos[index] = target;
    vel[index] = 0;
    return false;
}

export class AnimationEngine {
    constructor({ container, pill, hitZone = null, magZone, getConfig, onFrame = null, onSettled = null, onMotionSettled = null }) {
        this._container = container;
        this._pill = pill;
        this._hitZone = hitZone;
        this._magZone = magZone;
        this._getConfig = getConfig;
        this._onFrame = onFrame;
        this._onSettled = onSettled;
        this._onMotionSettled = onMotionSettled;

        this._geom = null;
        this._items = [];
        this._capacity = 0;
        this._ensureCapacity(16);
        this._springConfig = null;
        this._dragShiftsActive = false;
        this._extPillTarget = 0;
        this._extPillExtra = new Float64Array(1);
        this._extPillVel = new Float64Array(1);
        this._pillStartDelta = new Float64Array(1);
        this._pillStartDeltaVel = new Float64Array(1);
        this._pillLenDelta = new Float64Array(1);
        this._pillLenDeltaVel = new Float64Array(1);
        this._layoutDeltaActive = false;
        this._peakPill = new Float64Array(2);
        this._pillState = new Float64Array(2);
        this._focusPos = new Float64Array(1);
        this._focusVel = new Float64Array(1);
        this._focusInitialized = false;
        this._bounceScratch = { y: 0, sx: 1, sy: 1, done: true, restMs: 0 };
        this._wakeId = 0;
        this._rectScratch = { x: 0, y: 0, w: 0, h: 0, scale: 1 };
        this._pillBox = new Clutter.ActorBox();

        this._fish = new ScalarSpring(0);
        this._pointerAlong = null;
        this._lastActivePointer = null;
        this._layoutDirty = false;
        this._heldIndex = -1;
        this._suppressed = false;
        this._frozen = false;
        this._motionActive = false;
        this._wasMagnifying = false;
        this._magZoneActive = false;

        this._bounces = new Map(); // itemKey -> { mode, startUs, height, decay, stopAtMs }
        this._lastPillStart = NaN;
        this._lastPillLen = NaN;
        this._lastHzStart = NaN;
        this._lastHzLen = NaN;
        this._lastMzStart = NaN;
        this._lastMzLen = NaN;
        // The input region can grow during a hover, but only shrinks on leave.
        this._hoverBoundsReady = false;
        this._hoverMinHz = Infinity;
        this._hoverMaxHz = -Infinity;

        this._timeline = null;
        this._timelineSigId = 0;
        this._mappedSigId = 0;
        this._lastTickUs = 0;
        this._running = false;
        this._destroyed = false;

        if (this._container?.connect) {
            this._mappedSigId = this._container.connect('notify::mapped', () => {
                if (this._destroyed) return;
                if (!this._container.mapped)
                    this._stopTimeline();
                else if (this._layoutDirty || this._motionActive || this._bounces.size || this._fish.active())
                    this.kick();
            });
        }
    }

    get isMagnifying() {
        if (!this._geom) return false;
        if (this._pointerAlong !== null || this._heldIndex >= 0) return true;
        if (this._fish.value() > 0.004) return true;
        for (let i = 0; i < this._geom.chips.length; i++) {
            if (this._scales[i] > 1.004 || Math.abs(this._lifts[i]) > 0.25) return true;
        }
        return false;
    }

    get isMotionActive() { return this._motionActive && !this._frozen; }
    get isRunning() { return this._running; }
    get isFrozen() { return this._frozen; }
    get hasActivePointer() { return this._pointerAlong !== null; }

    containsAlong(along) {
        const start = this._pillState[0];
        return along >= start && along <= start + this._pillState[1];
    }

    snapshotLayout() {
        const {containerRect, vert, chips} = this._geom;
        const origin = vert ? containerRect.y : containerRect.x;
        const centers = new Map();
        for (let i = 0; i < chips.length; i++) {
            const center = origin + chips[i].center + this._offsets[i] + this._dragShifts[i];
            centers.set(chips[i].key, center);
        }
        return { centers, start: origin + this._pillState[0], length: this._pillState[1] };
    }

    glideFrom(previous) {
        // Subtract the new magnified layout, otherwise its displacement is
        // applied twice when an app opens underneath a stationary pointer.
        const {containerRect, vert, chips} = this._geom;
        const origin = vert ? containerRect.y : containerRect.x;
        const deltas = new Float64Array(chips.length);
        for (let i = 0; i < chips.length; i++) {
            const old = previous.centers.get(chips[i].key);
            if (old !== undefined)
                deltas[i] = old - (origin + chips[i].center + this._offsets[i]);
        }
        this.seedLayoutDeltas(deltas, previous.start - (origin + this._pillState[0]),
            previous.length - this._pillState[1]);
    }

    // Keep hover across shorter icons until the pointer clears the wave peak.
    getLiveWaveOuterEdge() {
        const g = this._geom;
        if (!g) return NaN;
        const c = g.containerRect;
        const cTx = Math.round(this._container?.translation_x ?? 0);
        const cTy = Math.round(this._container?.translation_y ?? 0);
        const crossOffset = g.iconCrossOffset ?? Math.round((g.dockH - g.iconSize) * 0.5);
        const chips = g.chips;
        let maxExtent = g.iconSize;
        for (let i = 0; i < chips.length; i++) {
            const ch = chips[i];
            if (ch.isDivider) continue;
            const extent = ch.w * (this._scales[i] || 1) + (this._lifts[i] || 0) + (this._bounceOffsets[i] || 0);
            if (extent > maxExtent) maxExtent = extent;
        }
        if (g.position === 'left')
            return c.x + cTx + g.pillCrossInContainer + crossOffset + maxExtent;
        if (g.position === 'right')
            return c.x + cTx + g.pillCrossInContainer + crossOffset + g.iconSize - maxExtent;
        return c.y + cTy + g.pillCrossInContainer + crossOffset + g.iconSize - maxExtent;
    }

    // Land active hops before freezing the menu anchor.
    settleBouncesImmediate() {
        if (this._bounces.size === 0 || !this._geom) return;
        this._bounces.clear();
        if (!this._layoutDirty && !this._motionActive) this._stopTimeline();
        this._applyVisuals(this._geom.chips.length, GLib.get_monotonic_time());
    }

    // Hold magnification while a menu or stack is open.
    setFrozen(frozen) {
        const next = Boolean(frozen);
        if (this._frozen === next) return;
        this._frozen = next;
        if (next) {
            this._motionActive = false;
            this._stopTimeline();
            this._settleIcons();
        } else {
            this.kick();
        }
    }

    _ensureCapacity(n) {
        if (n <= this._capacity) return;
        // Growing the model always resets slot state. All arrays use one backing store.
        const cap = Math.max(n, this._capacity * 2);
        const slots = new Float64Array(cap * 8);
        const view = i => slots.subarray(i * cap, (i + 1) * cap);
        this._scales = view(0);
        this._offsets = view(1);
        this._lifts = view(2);
        this._liftVel = view(3);
        this._bounceOffsets = view(4);
        this._dragTargets = view(5);
        this._dragShifts = view(6);
        this._dragVel = view(7);
        this._capacity = cap;
    }

    _resetDrag() {
        this._dragShiftsActive = false;
        this._dragTargets.fill(0);
        this._dragShifts.fill(0);
        this._dragVel.fill(0);
        this._extPillTarget = 0;
        this._extPillExtra[0] = 0;
        this._extPillVel[0] = 0;
        this._pillStartDelta[0] = 0;
        this._pillStartDeltaVel[0] = 0;
        this._pillLenDelta[0] = 0;
        this._pillLenDeltaVel[0] = 0;
        this._layoutDeltaActive = false;
    }

    setModel(geom, items) {
        const prev = this._geom?.chips;
        const chips = geom.chips;
        const n = chips.length;
        this._geom = geom;
        this._items = items;
        this._ensureCapacity(n);
        if (this._heldIndex >= 0) {
            const heldKey = prev?.[this._heldIndex]?.key;
            this._heldIndex = chips.findIndex(chip => chip.key === heldKey && !chip.isDivider);
            if (this._heldIndex >= 0) this._lastActivePointer = chips[this._heldIndex].center;
            else if (this._pointerAlong === null) this._fish.go(0);
        }

        // Never transfer a drag or a bounce to a different app at the same index.
        if (prev?.length !== n || chips.some((chip, i) => chip.key !== prev[i].key)) {
            this._resetDrag();
            for (const [key, bounce] of this._bounces) {
                bounce.index = chips.findIndex(chip => chip.key === key);
                if (bounce.index < 0) this._bounces.delete(key);
            }
        }
        this._lastPillStart = NaN;
        this._lastPillLen = NaN;
        this._lastHzStart = NaN;
        this._lastHzLen = NaN;
        this._lastMzStart = NaN;
        this._lastMzLen = NaN;
        this._hoverBoundsReady = false;
        this._hoverMinHz = Infinity;
        this._hoverMaxHz = -Infinity;
        this._applyFrame(GLib.get_monotonic_time(), 0);
        if (this._motionActive || this._fish.active() || this._bounces.size)
            this.kick();
    }

    setPointer(alongPx) {
        if (this._frozen) return;

        if (alongPx === null || alongPx === undefined) {
            if (this._pointerAlong !== null) {
                this._pointerAlong = null;
                if (this._heldIndex < 0)
                    this._fish.go(0);
                this.kick();
            }
            return;
        }

        const wasIdle = this._pointerAlong === null;
        if (!wasIdle && Math.abs(alongPx - this._pointerAlong) < 0.25)
            return;
        this._pointerAlong = alongPx;
        this._lastActivePointer = alongPx;
        if (!this._focusInitialized || (wasIdle && this._fish.value() <= 0.004)) {
            // A quick return during collapse keeps the wave’s position and velocity.
            this._focusPos[0] = alongPx;
            this._focusVel[0] = 0;
            this._focusInitialized = true;
        }
        if (wasIdle && !this._suppressed)
            this._fish.go(1);
        this.kick();
    }

    // Preserve the cursor position across changes to the container bounds.
    retargetPointer(alongPx) {
        if (alongPx === null || alongPx === undefined) return;
        this._pointerAlong = alongPx;
        this._lastActivePointer = alongPx;
        this._focusPos[0] = alongPx;
        this._focusVel[0] = 0;
        this._focusInitialized = true;
    }

    notifyConfigChanged() {
        if (this._destroyed || !this._geom) return;
        this._hoverBoundsReady = false;
        if (!animationsEnabled()) {
            this._applyImmediate();
        } else if (this._frozen) {
            this._applyFrame(GLib.get_monotonic_time(), 0);
            this._onFrame?.();
        } else {
            this.kick();
        }
    }

    updateMagZoneRect(magZoneRect) {
        if (!this._geom || !magZoneRect) return;
        this._geom.magZoneRect = magZoneRect;
        if (this._magZone && this._magZoneActive) {
            this._lastMzStart = NaN;
            this._lastMzLen = NaN;
            this._syncInputZones(this._lastPillStart, this._lastPillLen);
        }
    }

    // Seed displacement from the previous layout so retained icons stay in place on the first frame.
    seedLayoutDeltas(itemDeltas, pillStartDelta = 0, pillLenDelta = 0) {
        if (!this._geom || !animationsEnabled()) return;
        const n = this._geom.chips.length;
        let any = false;
        if (itemDeltas) {
            for (let i = 0; i < n && i < itemDeltas.length; i++) {
                const d = itemDeltas[i];
                if (Math.abs(d) > 0.5) {
                    this._dragShifts[i] = d;
                    this._dragTargets[i] = 0;
                    this._dragVel[i] = 0;
                    this._dragShiftsActive = true;
                    any = true;
                }
            }
        }
        if (Math.abs(pillStartDelta) > 0.5 || Math.abs(pillLenDelta) > 0.5) {
            this._pillStartDelta[0] = pillStartDelta;
            this._pillStartDeltaVel[0] = 0;
            this._pillLenDelta[0] = pillLenDelta;
            this._pillLenDeltaVel[0] = 0;
            this._layoutDeltaActive = true;
            any = true;
        }
        if (any) {
            this._applyFrame(GLib.get_monotonic_time(), 0);
            this.kick();
        }
    }

    holdIndex(idx) {
        this._heldIndex = idx;
        if (idx >= 0 && !this._suppressed) {
            this._pointerAlong = null;
            if (this._geom?.chips?.[idx])
                this._lastActivePointer = this._geom.chips[idx].center;
            this._fish.go(1);
        } else if (this._pointerAlong === null) {
            this._fish.go(0);
        }
        this.kick();
    }

    setSuppressed(suppressed) {
        const next = Boolean(suppressed);
        if (this._suppressed === next) return;
        this._suppressed = next;
        if (next) {
            this._pointerAlong = null;
            this._fish.go(0);
        } else {
            this._fish.go(this._pointerAlong !== null || this._heldIndex >= 0 ? 1 : 0);
        }
        this.kick();
    }

    setDragShiftTarget(index, shiftPx) {
        if (!this._geom || index < 0 || index >= this._geom.chips.length) return;
        if (Math.abs(this._dragTargets[index] - shiftPx) < 0.1) return;
        this._dragTargets[index] = shiftPx;
        this._dragShiftsActive = true;
        this.kick();
    }

    clearDragTargets() {
        if (!this._geom) return;
        const n = this._geom.chips.length;
        let changed = false;
        for (let i = 0; i < n; i++) {
            if (this._dragTargets[i] !== 0 || Math.abs(this._dragShifts[i]) > 0.05) {
                this._dragTargets[i] = 0;
                changed = true;
            }
        }
        if (changed) {
            this._dragShiftsActive = true;
            this.kick();
        }
    }

    clearDragShiftsImmediate() {
        if (!this._dragShiftsActive && this._extPillTarget === 0 && this._extPillExtra[0] === 0) return;
        this._resetDrag();
        if (this._geom) this._applyFrame(GLib.get_monotonic_time(), 0);
    }

    setExternalPillExtra(extraPx, immediate = false) {
        const target = Math.max(0, Number(extraPx) || 0);
        if (immediate) {
            this._extPillTarget = target;
            this._extPillExtra[0] = target;
            this._extPillVel[0] = 0;
            if (this._geom) this._applyFrame(GLib.get_monotonic_time(), 0);
            return;
        }
        if (Math.abs(this._extPillTarget - target) < 0.1) return;
        this._extPillTarget = target;
        this.kick();
    }

    startBounce(key, mode = 'once', height = null, decay = null) {
        if (!key || !this._geom || !animationsEnabled()) return;
        const index = this._geom.chips.findIndex(chip => chip.key === key && !chip.isDivider);
        if (index < 0) return;
        const cfg = this._getConfig();
        const cfgH = cfg.bounceHeight ?? 26;
        if (cfgH <= 0 && height === null) return;
        const baseH = liquidnixBounceHeight(this._geom?.cell ?? 68);
        const h = height ?? (baseH * (cfgH / 26));
        if (h <= 0.5) return;
        const d = decay ?? cfg.bounceDecay ?? 0.5;
        const existing = this._bounces.get(key);
        if (existing?.mode === mode && existing.stopAtMs === null && !this._wakeId)
            return;
        this._bounces.set(key, {
            mode, index,
            startUs: GLib.get_monotonic_time(),
            height: h,
            decay: d,
            stopAtMs: null,
        });
        if (!this._frozen) this._startTimeline();
    }

    finishLaunch(key) {
        const b = this._bounces.get(key);
        if (b?.mode !== 'launch' || b.stopAtMs !== null) return;
        const elapsed = (GLib.get_monotonic_time() - b.startUs) / 1000;
        b.stopAtMs = Math.max(1, Math.ceil(elapsed / LAUNCH_HOP_MS)) * LAUNCH_HOP_MS;
    }

    pickChip(pointerAlong, skipDividers = true, extraSlop = 0) {
        if (!this._geom) return -1;
        const baseSlop = Math.max(14, (this._geom.padAlong ?? 10) + 6);
        const slop = Math.max(baseSlop, extraSlop);
        return pickChipIndex(this._geom.chips, this._offsets, this._scales, pointerAlong, slop, skipDividers);
    }

    getChipVisualRect(index, reuseScratch = false) {
        if (!this._geom || index < 0 || index >= this._geom.chips.length) return null;
        const g = this._geom;
        const chip = g.chips[index];
        const scale = this._scales[index] || 1;
        const lift = (this._lifts[index] || 0) + (this._bounceOffsets[index] || 0);
        const offset = (this._offsets[index] || 0) + (this._dragShifts[index] || 0);
        const visualW = chip.w * scale;
        const centerAlong = chip.center + offset;
        const c = g.containerRect;
        const cTx = Math.round(this._container?.translation_x ?? 0);
        const cTy = Math.round(this._container?.translation_y ?? 0);
        const crossOffset = g.iconCrossOffset ?? Math.round((g.dockH - g.iconSize) * 0.5);
        const out = reuseScratch ? this._rectScratch : {};

        if (g.vert) {
            const baseCross = g.pillCrossInContainer + crossOffset;
            const x = g.position === 'left'
                ? c.x + cTx + baseCross + lift
                : c.x + cTx + g.pillCrossInContainer + crossOffset + g.iconSize - visualW - lift;
            out.x = Math.round(x);
            out.y = Math.round(c.y + cTy + centerAlong - visualW * 0.5);
            out.w = Math.round(visualW);
            out.h = Math.round(visualW);
            out.scale = scale;
            return out;
        }
        const baseBottom = c.y + cTy + g.pillCrossInContainer + crossOffset + g.iconSize;
        out.x = Math.round(c.x + cTx + centerAlong - visualW * 0.5);
        out.y = Math.round(baseBottom - visualW - lift);
        out.w = Math.round(visualW);
        out.h = Math.round(visualW);
        out.scale = scale;
        return out;
    }

    snapToRest() {
        this._stopTimeline();
        this._pointerAlong = null;
        this._lastActivePointer = null;
        this._focusInitialized = false;
        this._focusVel[0] = 0;
        this._layoutDirty = false;
        this._heldIndex = -1;
        this._fish.snap(0);
        this._bounces.clear();

        if (!this._geom) return;
        this._resetDrag();
        this._applyFrame(GLib.get_monotonic_time(), 0, false);
        this._motionActive = false;
        this._wasMagnifying = false;
        this._onMotionSettled?.();
        this._onSettled?.();
    }

    kick() {
        if (this._destroyed || this._frozen || !this._geom) return;
        this._layoutDirty = true;
        if (this._running) return;
        if (animationsEnabled()) this._startTimeline();
        else this._applyImmediate();
    }

    _focusAlong(n) {
        if (this._pointerAlong !== null) return this._pointerAlong;
        if (this._heldIndex >= 0 && this._heldIndex < n) return this._geom.chips[this._heldIndex].center;
        return this._lastActivePointer;
    }

    _applyImmediate() {
        this._stopTimeline();
        this._bounces.clear();
        const active = !this._suppressed && (this._pointerAlong !== null || this._heldIndex >= 0);
        this._fish.snap(active ? 1 : 0);
        this._layoutDirty = false;
        this._motionActive = false;
        this._wasMagnifying = active;
        this._applyFrame(GLib.get_monotonic_time(), 0, false);
        this._onFrame?.();
        this._onMotionSettled?.();
        if (!active) this._onSettled?.();
    }

    _startTimeline() {
        if (this._running || this._destroyed || this._frozen || !this._container?.get_stage?.()) return;
        this._cancelWake();
        // notify::mapped resumes queued work when the actor regains its frame clock.
        if (!this._container.mapped) return;
        this._running = true;
        this._lastTickUs = GLib.get_monotonic_time();

        if (!this._timeline) {
            this._timeline = new Clutter.Timeline({
                duration: 3600000,
                repeat_count: -1,
            });
            this._timelineSigId = this._timeline.connect('new-frame', () => {
                this._onTick();
            });
        }
        try { this._timeline.set_actor(this._container); } catch {}
        this._timeline.start();
    }

    _cancelWake() {
        if (this._wakeId) GLib.source_remove(this._wakeId);
        this._wakeId = 0;
    }

    _stopTimeline() {
        this._cancelWake();
        this._running = false;
        if (this._timeline) {
            try { this._timeline.stop(); } catch {}
        }
    }

    _onTick() {
        if (this._destroyed || !this._geom || this._frozen || !this._container?.mapped) {
            this._motionActive = false;
            this._stopTimeline();
            return;
        }
        if (!animationsEnabled()) {
            this._applyImmediate();
            return;
        }

        const nowUs = GLib.get_monotonic_time();
        if (!this._layoutDirty && !this._motionActive) {
            // Stable layout. Only visit the bouncing tiles, including their landing frame.
            let restMs = Infinity;
            for (const bounce of this._bounces.values()) {
                this._applyItem(bounce.index, nowUs, bounce);
                if (this._bounceScratch.done || this._bounceScratch.restMs > 0)
                    this._items[bounce.index]?.settleIcon?.();
                if (!this._bounceScratch.done)
                    restMs = Math.min(restMs, this._bounceScratch.restMs);
            }
            this._onFrame?.();
            if (!this._layoutDirty && restMs > 0 && this._running) {
                this._stopTimeline();
                // No redraws during the gaps between attention bursts.
                if (Number.isFinite(restMs) && this._bounces.size) {
                    this._wakeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.ceil(restMs), () => {
                        this._wakeId = 0;
                        this._startTimeline();
                        return GLib.SOURCE_REMOVE;
                    });
                }
            }
            return;
        }
        // Clutter's clock follows the monitor. The first frame may have no delta.
        const delta = this._timeline.get_delta();
        const dt = delta > 0 ? delta / 1000 : (nowUs - this._lastTickUs) / 1e6;
        this._lastTickUs = nowUs;
        this._layoutDirty = false;
        const wasMoving = this._motionActive;
        const moving = this._applyFrame(nowUs, Math.max(0.001, Math.min(0.1, dt)), true);
        this._onFrame?.();

        // Frame callbacks may retarget a moving pointer or dismiss a popup.
        if (!moving && !this._layoutDirty) {
            this._motionActive = false;
            if (wasMoving || this._heldIndex >= 0) this._onMotionSettled?.();
            if (this._wasMagnifying && !this.isMagnifying) {
                this._wasMagnifying = false;
                this._lastActivePointer = null;
                this._onSettled?.();
            }
            if (!this._layoutDirty && !this._bounces.size) this._stopTimeline();
        }
    }

    _applyFrame(nowUs, dtSec, animate = animationsEnabled()) {
        const g = this._geom;
        const cfg = this._getConfig();
        const chips = g.chips;
        const n = chips.length;
        // SettingsStore replaces its snapshot rather than mutating it.
        if (this._springConfig !== cfg) {
            this._springConfig = cfg;
            this._spring = magnificationSpringParams(cfg);
        }
        const { omega, zeta } = this._spring;
        const damping = Math.max(0.2, Math.min(1.0, cfg.springDamping ?? 0.82));

        // Preserve velocity across direction changes, with no bounce on collapse.
        let magMoving = false;
        if (dtSec > 0 && this._fish.active()) {
            const envOmega = Math.max(14, Math.min(48, omega * 0.42));
            const collapsing = this._fish.target <= 0.001;
            const envZeta = collapsing
                ? Math.max(1.0, zeta)
                : Math.max(0.78, Math.min(1.08, 0.74 + 0.28 * damping));
            if (this._fish.step(envOmega, envZeta, dtSec))
                magMoving = true;
        } else if (this._fish.active()) {
            magMoving = true;
        }
        const env = Math.max(0, Math.min(1.04, this._fish.value()));

        const rawFocus = this._focusAlong(n);
        const zoomMax = cfg.zoomMax ?? 1;
        const zoomRange = cfg.zoomRange ?? 155;
        const curve = cfg.magnificationCurve ?? 2.0;
        const hoverLift = cfg.hoverLift ?? 0;
        const invZoomDelta = zoomMax > 1.001 ? 1 / (zoomMax - 1) : 0;
        const containerAlong = g.vert ? g.containerRect.h : g.containerRect.w;

        let focusAlong = rawFocus;
        if (rawFocus == null) {
            this._focusInitialized = false;
            this._focusVel[0] = 0;
        } else {
            if (!this._focusInitialized || dtSec <= 0) {
                this._focusPos[0] = rawFocus;
                this._focusVel[0] = 0;
                this._focusInitialized = true;
            } else if (this._pointerAlong !== null || this._heldIndex >= 0) {
                const pointer = this._pointerAlong !== null;
                const speed = pointer ? Math.max(26, Math.min(110, omega * 0.88)) : omega;
                const dampingRatio = pointer ? Math.max(0.96, Math.min(1.08, zeta)) : zeta;
                if (stepSpringArray(this._focusPos, this._focusVel, 0, rawFocus,
                    speed, dampingRatio, dtSec, 0.12, 1.5))
                    magMoving = true;
            }
            focusAlong = this._focusPos[0];
        }

        solveMacFisheyeLayout(
            chips,
            env > 1e-4 ? focusAlong : null,
            env,
            zoomMax,
            zoomRange,
            curve,
            g.pillOffset,
            g.pillLen,
            g.padAlong,
            this._scales,
            this._offsets,
            this._pillState,
            4,
            Math.max(4, containerAlong - 4)
        );

        let maxScale = 1;
        let hasShifts = false;
        for (let i = 0; i < n; i++) {
            const scale = this._scales[i];
            const targetLift = hoverLift > 0 && scale > 1 && !chips[i].isDivider
                ? hoverLift * Math.min(1, (scale - 1) * invZoomDelta) : 0;
            if (dtSec > 0 && (targetLift || this._lifts[i] || this._liftVel[i])) {
                if (stepSpringArray(this._lifts, this._liftVel, i, targetLift, omega * 1.35,
                    Math.max(0.90, zeta), dtSec, 0.02, 0.5))
                    magMoving = true;
            } else {
                this._lifts[i] = targetLift;
                this._liftVel[i] = 0;
            }
            if (this._dragShiftsActive) {
                const target = this._dragTargets[i];
                if (slide(this._dragShifts, this._dragVel, i, target, dtSec, animate)) {
                    magMoving = true;
                    hasShifts = true;
                } else if (target !== 0) {
                    hasShifts = true;
                }
            }
            if (scale > maxScale) maxScale = scale;
        }
        this._dragShiftsActive = hasShifts;

        if (this._layoutDeltaActive) {
            const startMoving = slide(this._pillStartDelta, this._pillStartDeltaVel, 0, 0, dtSec, animate);
            const lengthMoving = slide(this._pillLenDelta, this._pillLenDeltaVel, 0, 0, dtSec, animate);
            this._layoutDeltaActive = startMoving || lengthMoving;
            magMoving ||= this._layoutDeltaActive;
            const maxLen = Math.max(g.dockH, containerAlong - 4);
            const nextLen = Math.max(g.dockH, Math.min(maxLen, this._pillState[1] + this._pillLenDelta[0]));
            const nextStart = Math.max(0, Math.min(containerAlong - nextLen, this._pillState[0] + this._pillStartDelta[0]));
            this._pillState[0] = nextStart;
            this._pillState[1] = nextLen;
        }

        if (this._extPillTarget || this._extPillExtra[0] || this._extPillVel[0]) {
            if (slide(this._extPillExtra, this._extPillVel, 0, this._extPillTarget, dtSec, animate))
                magMoving = true;
            if (this._extPillExtra[0] > 0.05) {
                const maxLen = Math.max(g.dockH, containerAlong - 8);
                const newLen = Math.min(maxLen, this._pillState[1] + this._extPillExtra[0]);
                const halfGrow = (newLen - this._pillState[1]) * 0.5;
                this._pillState[0] = Math.max(4, Math.min(containerAlong - 4 - newLen, this._pillState[0] - halfGrow));
                this._pillState[1] = newLen;
            }
        }

        if (magMoving) this._motionActive = true;
        if (maxScale > 1.004 || this._pointerAlong !== null || this._heldIndex >= 0 || env > 0.004)
            this._wasMagnifying = true;

        this._applyVisuals(n, nowUs);
        if (!magMoving) this._settleIcons();
        this._setMagZoneActive(!this._frozen && (maxScale > 1.005 || this._pointerAlong !== null));
        return magMoving;
    }

    _settleIcons() {
        for (const item of this._items) item?.settleIcon?.();
    }

    _applyItem(i, nowUs, bounce) {
        const item = this._items[i];
        if (!item) return;
        const chip = this._geom.chips[i];
        const offset = this._offsets[i] + this._dragShifts[i];
        if (chip.isDivider) {
            if (item._aquaDivOff !== offset) {
                item._aquaDivOff = offset;
                if (this._geom.vert) item.translation_y = offset;
                else item.translation_x = offset;
            }
            return;
        }

        let y = 0, sx = 1, sy = 1;
        if (bounce) {
            const elapsed = (nowUs - bounce.startUs) / 1000;
            const hop = evaluateBounce(bounce.mode, elapsed, bounce.height, bounce.decay,
                bounce.stopAtMs, this._bounceScratch);
            if (hop.done) this._bounces.delete(chip.key);
            y = hop.y;
            sx = hop.sx;
            sy = hop.sy;
        }
        this._bounceOffsets[i] = y;
        item.applyTransform(this._scales[i], offset, this._lifts[i], y, sx, sy);
    }

    _applyVisuals(n, nowUs) {
        const g = this._geom;
        const bouncing = this._bounces.size > 0;
        for (let i = 0; i < n; i++)
            this._applyItem(i, nowUs, bouncing ? this._bounces.get(g.chips[i].key) : null);

        const rawStart = this._pillState[0];
        const rawLen = Math.max(g.dockH, this._pillState[1]);
        // Round both edges independently. Commit size before Blur My Shell reads
        // transformed bounds, otherwise it sees the previous width at the new origin.
        const pStart = Math.round(rawStart);
        const pLen = Math.max(g.dockH, Math.round(rawStart + rawLen) - pStart);
        const resized = pLen !== this._lastPillLen;
        const moved = pStart !== this._lastPillStart;
        if (resized && this._pill) {
            const w = g.vert ? g.dockH : pLen;
            const h = g.vert ? pLen : g.dockH;
            this._pill.set_size(w, h);
            if (this._pill.mapped) {
                this._pillBox.set_origin(g.vert ? g.pillCrossInContainer : 0, g.vert ? 0 : g.pillCrossInContainer);
                this._pillBox.set_size(w, h);
                this._pill.allocate(this._pillBox);
            }
        }
        if (moved && this._pill) {
            if (g.vert) this._pill.translation_y = pStart;
            else this._pill.translation_x = pStart;
        }
        this._lastPillLen = pLen;
        this._lastPillStart = pStart;
        if (resized || moved || (this._pointerAlong !== null) !== this._hoverBoundsReady)
            this._syncInputZones(pStart, pLen);
    }

    _syncInputZones(pStart, pLen) {
        const g = this._geom;
        if (!g) return;
        const c = g.containerRect;
        const cAlong = g.vert ? c.h : c.w;
        // Grow the input area once per hover to avoid updating Mutter regions on every frame.
        const hovering = this._pointerAlong !== null;
        let hzStart, hzEnd;
        if (hovering) {
            if (!this._hoverBoundsReady) {
                this._hoverBoundsReady = true;
                const cfg = this._getConfig();
                const midIdx = g.chips.length >> 1;
                const peakPill = this._peakPill;
                solveMacFisheyeLayout(
                    g.chips,
                    g.chips[midIdx]?.center ?? (g.pillOffset + g.pillLen * 0.5),
                    1.0,
                    cfg.zoomMax ?? 1,
                    cfg.zoomRange ?? 155,
                    cfg.magnificationCurve ?? 2.0,
                    g.pillOffset,
                    g.pillLen,
                    g.padAlong,
                    null,
                    null,
                    peakPill,
                    4,
                    Math.max(4, cAlong - 4)
                );
                let curStart = Math.min(g.pillOffset, Math.floor(peakPill[0]), pStart);
                let curEnd = Math.max(g.pillOffset + g.pillLen, Math.ceil(peakPill[0] + peakPill[1]), pStart + pLen);
                if (curStart <= 12) curStart = 0;
                if (cAlong - curEnd <= 12) curEnd = cAlong;
                this._hoverMinHz = curStart;
                this._hoverMaxHz = curEnd;
            } else {
                if (pStart < this._hoverMinHz) this._hoverMinHz = pStart <= 12 ? 0 : pStart;
                if (pStart + pLen > this._hoverMaxHz) this._hoverMaxHz = (cAlong - (pStart + pLen)) <= 12 ? cAlong : (pStart + pLen);
            }
            hzStart = this._hoverMinHz;
            hzEnd = this._hoverMaxHz;
        } else {
            this._hoverBoundsReady = false;
            this._hoverMinHz = Infinity;
            this._hoverMaxHz = -Infinity;
            // Keep the extra drop area available during an external drag.
            if (this._extPillExtra[0] > 0.5) {
                hzStart = pStart;
                hzEnd = pStart + pLen;
            } else {
                hzStart = Math.round(g.pillOffset);
                hzEnd = Math.round(g.pillOffset + g.pillLen);
            }
        }
        const hzLen = Math.max(g.dockH, hzEnd - hzStart);

        // Include the screen edge even when display scaling rounds inward.
        if (this._hitZone && (hzStart !== this._lastHzStart || hzLen !== this._lastHzLen)) {
            this._lastHzStart = hzStart;
            this._lastHzLen = hzLen;
            if (g.position === 'left') {
                this._hitZone.set_position(c.x - 2, c.y + hzStart);
                this._hitZone.set_size(c.w + 2, hzLen);
            } else if (g.position === 'right') {
                this._hitZone.set_position(c.x, c.y + hzStart);
                this._hitZone.set_size(c.w + 2, hzLen);
            } else {
                this._hitZone.set_position(c.x + hzStart, c.y);
                this._hitZone.set_size(hzLen, c.h + 2);
            }
        }
        if (this._magZone && this._magZoneActive && (hzStart !== this._lastMzStart || hzLen !== this._lastMzLen)) {
            this._lastMzStart = hzStart;
            this._lastMzLen = hzLen;
            const mr = g.magZoneRect;
            if (g.vert) {
                this._magZone.set_position(mr.x, c.y + hzStart);
                this._magZone.set_size(mr.w, hzLen);
            } else {
                this._magZone.set_position(c.x + hzStart, mr.y);
                this._magZone.set_size(hzLen, mr.h);
            }
        }
    }

    _setMagZoneActive(active) {
        if (!this._magZone || !this._geom) return;
        if (this._magZoneActive === active) return;
        this._magZoneActive = active;
        if (active) {
            this._lastMzStart = NaN;
            this._lastMzLen = NaN;
            this._syncInputZones(this._lastPillStart, this._lastPillLen);
            this._magZone.show();
        } else {
            this._lastMzStart = NaN;
            this._lastMzLen = NaN;
            this._magZone.set_size(0, 0);
            this._magZone.hide();
        }
    }

    forceHideMagZone() {
        this._setMagZoneActive(false);
    }

    destroy() {
        this._destroyed = true;
        this._stopTimeline();
        if (this._mappedSigId && this._container) {
            try { this._container.disconnect(this._mappedSigId); } catch {}
            this._mappedSigId = 0;
        }
        if (this._timeline) {
            if (this._timelineSigId) {
                try { this._timeline.disconnect(this._timelineSigId); } catch {}
                this._timelineSigId = 0;
            }
            try { this._timeline.set_actor(null); } catch {}
            this._timeline = null;
        }
        this._bounces.clear();
        this._items = [];
        this._geom = null;
        this._container = null;
        this._pill = null;
        this._hitZone = null;
        this._magZone = null;
        this._onFrame = null;
        this._onSettled = null;
        this._onMotionSettled = null;
        this._getConfig = null;
        this._springConfig = null;
    }
}
