// Capture motion only during a drag. Shell DND handles incoming apps and files.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { dragSourceApp, hideOverviewSafe, setDropDelegate } from '../compat/shell.js';
import { clearGlassBlur } from '../core/blur.js';
import { _ } from '../core/i18n.js';
import {
    ModalSession,
    TimeoutGroup,
    animationsEnabled,
    appWindowsForConfig,
    clamp,
    logError,
} from '../core/utils.js';
import { travelDurationMs } from '../math/physics.js';
import { dragInsertionIndex } from '../math/layout.js';
import { trashFileAsync } from '../services/fileService.js';
import { DRAG_THRESHOLD_PX, createDragFlyer, settleDrag, showDragBadge } from '../ui/icons.js';

export class DragController {
    constructor({
        container,
        hitZone = null,
        monitorIndex,
        getConfig,
        getSettingsRaw,
        getGeom,
        getItems,
        engine,
        onCommitSync = null,
        onCancelPress = null,
        onDragStateChange,
    }) {
        this._container = container;
        this._hitZone = hitZone;
        this._monitorIndex = monitorIndex;
        this._getConfig = getConfig;
        this._getSettingsRaw = getSettingsRaw;
        this._getGeom = getGeom;
        this._getItems = getItems;
        this._engine = engine;
        this._onCommitSync = onCommitSync;
        this._onCancelPress = onCancelPress;
        this._onDragStateChange = onDragStateChange;

        this._timers = new TimeoutGroup();
        this._modal = new ModalSession(this._timers, 'DragController');
        this._captureId = 0;

        this._pending = null;
        this._active = null;
        this._dropFlyer = null;
        this._finishDrop = null;
        this._dropItem = null;
        this._externalSlot = null;

        // Register GNOME Shell DND drop delegate on both pill _hitZone and container
        setDropDelegate(container, {
            handleDragOver: source => this._handleExternalOver(source),
            acceptDrop: (source, actor, x, y) => this._handleExternalDrop(source, x, y, container),
        });
        if (hitZone) {
            setDropDelegate(hitZone, {
                handleDragOver: source => this._handleExternalOver(source),
                acceptDrop: (source, actor, x, y) => this._handleExternalDrop(source, x, y, hitZone),
            });
        }
    }

    get isDragging() { return Boolean(this._active || this._dropFlyer || this._externalSlot !== null); }

    settleMotion() {
        if (this._finishDrop) this._finishDrop();
        settleDrag(this._active);
    }

    _cleanupDropFlyer() {
        this._finishDrop = null;
        if (this._dropFlyer) {
            try { this._dropFlyer.remove_all_transitions(); this._dropFlyer.destroy(); } catch {}
            this._dropFlyer = null;
        }
        if (this._dropItem) {
            try { this._dropItem.isDragging = false; } catch {}
            this._dropItem = null;
        }
    }

    onPress(item, chipIndex, stageX, stageY) {
        this.cancel();
        if (!item?.entry) return false;
        const cfg = this._getConfig();
        const { kind, pinned } = item.entry;
        // Running apps can be dragged to open even when their position is fixed.
        const movable = kind === 'apps'
            ? !cfg.layoutLocked
            : (kind === 'app' && (cfg.dragToOpen || (pinned && !cfg.layoutLocked)));
        if (!movable) return false;

        this._pending = { item, chipIndex, startX: stageX, startY: stageY };
        this._attachStageCapture();
        return true;
    }

    _attachStageCapture() {
        if (this._captureId) return;
        this._captureId = global.stage.connect('captured-event', (_stage, ev) => {
            const type = ev.type();
            if (type === Clutter.EventType.MOTION) {
                const [sx, sy] = ev.get_coords();
                this._onStageMotion(sx, sy);
                return this._active ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
            }
            if (type === Clutter.EventType.BUTTON_RELEASE && ev.get_button() === Clutter.BUTTON_PRIMARY) {
                if (this._active) {
                    const [sx, sy] = ev.get_coords();
                    this._finish(sx, sy);
                    return Clutter.EVENT_STOP;
                }
                this._detachPending();
                return Clutter.EVENT_PROPAGATE;
            }
            if (type === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                if (this._active || this._pending) {
                    if (this._active) this._finish(0, 0, true);
                    else {
                        this._detachPending();
                        this._onCancelPress?.();
                    }
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    // Keep dragging across unrelated app changes, but release the grab before
    // replacing the source or reordering the pinned slots under it.
    onItemsChanging(entries) {
        const drag = this._active ?? this._pending;
        if (!drag) {
            if (this._dropFlyer) this.cancel();
            return;
        }
        const items = this._getItems();
        if (entries[drag.chipIndex]?.key !== drag.item.entry.key ||
            drag.movableIndices?.some(i => entries[i]?.key !== items[i]?.entry.key))
            this.cancel();
    }

    _detachStageCapture() {
        if (this._captureId) {
            try { global.stage.disconnect(this._captureId); } catch {}
            this._captureId = 0;
        }
    }

    _detachPending() {
        this._pending = null;
        if (!this._active) this._detachStageCapture();
    }

    _onStageMotion(stageX, stageY) {
        if (this._pending && !this._active) {
            const dx = stageX - this._pending.startX;
            const dy = stageY - this._pending.startY;
            if (dx * dx + dy * dy < DRAG_THRESHOLD_PX ** 2) return;
            this._begin(this._pending, stageX, stageY);
            this._pending = null;
        }
        if (this._active) this._update(stageX, stageY);
    }

    _begin(pending, x, y) {
        const cfg = this._getConfig();
        const geom = this._getGeom();
        if (!geom) return;

        const { item, chipIndex } = pending;
        const size = geom.iconSize;
        const movableIndices = this._movableIndices();
        const fromSlot = movableIndices.indexOf(chipIndex);
        const canReorderSlot = fromSlot >= 0;
        if (!canReorderSlot && (!cfg.dragToOpen || item.entry.kind !== 'app')) return;

        // Capture the icon before suppressing magnification.
        const liveRect = this._engine.getChipVisualRect(chipIndex);
        this._modal.push(Main);
        const flyer = createDragFlyer(item.entry.gicon, size, x, y, liveRect);
        item.isDragging = true;
        this._active = {
            item,
            entry: item.entry,
            chipIndex,
            movableIndices,
            fromSlot,
            canReorderSlot,
            targetSlot: fromSlot,
            lastAlong: geom.vert ? pending.startY : pending.startX,
            outside: false,
            openHint: _('↗ Open'),
            flyer,
            badge: null,
            slotGeom: null,
            size,
        };
        this._engine.setSuppressed(true);
        this._onDragStateChange?.(true);
    }

    _movableIndices() {
        const items = this._getItems();
        const out = [];
        for (let i = 0; i < items.length; i++) {
            const e = items[i]?.entry;
            if (e && (e.kind === 'apps' || (e.kind === 'app' && e.pinned)))
                out.push(i);
        }
        return out;
    }

    _isOutsidePill(stageX, stageY, geom) {
        const r = geom.pillRect;
        const pad = Math.max(24, geom.dockH * 0.6);
        return stageX < r.x - pad || stageX > r.x + r.w + pad ||
            stageY < r.y - pad || stageY > r.y + r.h + pad;
    }

    _update(stageX, stageY) {
        const a = this._active;
        const cfg = this._getConfig();
        const geom = this._getGeom();
        if (!a || !geom) return;

        const half = a.size * 0.5;
        a.flyer.set_translation(Math.round(stageX - half), Math.round(stageY - half), 0);

        const outside = this._isOutsidePill(stageX, stageY, geom);
        a.outside = outside;

        const canReorder = !cfg.layoutLocked && a.canReorderSlot;
        const canOpen = Boolean(cfg.dragToOpen) && a.entry.kind === 'app';

        if (!outside && canReorder) {
            const along = geom.vert ? stageY : stageX;
            const origin = geom.vert ? geom.containerRect.y : geom.containerRect.x;
            const localAlong = along - origin;
            const prevLocal = a.lastAlong - origin;
            a.lastAlong = along;

            const slot = dragInsertionIndex(geom.chips, a.movableIndices, a.targetSlot, localAlong, prevLocal);
            if (slot !== a.targetSlot || a.slotGeom !== geom) {
                a.targetSlot = slot;
                a.slotGeom = geom;
                this._applySlotShifts(a, geom);
            }
        } else if (a.slotGeom) {
            a.slotGeom = null;
            this._engine.clearDragTargets();
        }
        showDragBadge(a, outside && canOpen ? a.openHint : null, stageX, stageY, cfg);
    }

    _applySlotShifts(a, geom) {
        const step = geom.iconSize + geom.iconSpacing;
        const from = a.fromSlot;
        const to = a.targetSlot;

        for (let slot = 0; slot < a.movableIndices.length; slot++) {
            const chipIdx = a.movableIndices[slot];
            if (chipIdx === a.chipIndex) continue;
            let shift = 0;
            if (to > from && slot > from && slot <= to) shift = -step;
            else if (to < from && slot >= to && slot < from) shift = step;
            this._engine.setDragShiftTarget(chipIdx, shift);
        }
    }

    _finish(stageX, stageY, cancelled = false) {
        const a = this._active;
        const cfg = this._getConfig();
        const geom = this._getGeom();
        this._detachStageCapture();
        this._modal.pop(Main);

        if (!a) return;
        if (cancelled) this._engine.clearDragTargets();
        else this._update(stageX, stageY);

        const shouldOpen = !cancelled && a.outside && cfg.dragToOpen && a.entry.kind === 'app' && a.entry.app;
        const shouldReorder = !cancelled && !a.outside && !cfg.layoutLocked && a.canReorderSlot && a.targetSlot !== a.fromSlot;

        if (shouldOpen) {
            this._active = null;
            this._engine.clearDragShiftsImmediate();
            a.item.isDragging = false;
            this._destroyOverlay(a);
            this._dragOpenApp(a.entry.app, cfg);
            this._engine.setSuppressed(false);
            this._onDragStateChange?.(false);
            return;
        }

        const commitAndReveal = () => {
            this._cleanupDropFlyer();
            this._engine?.clearDragShiftsImmediate();
            if (shouldReorder) {
                this._commitReorder(a);
                // Apply the new order before exposing the original tile.
                try { this._onCommitSync?.(); } catch {}
            }
            try { a.item.isDragging = false; } catch {}
            this._engine?.setSuppressed(false);
            this._onDragStateChange?.(false);
        };

        // Keep the gap open until the icon lands.
        if (animationsEnabled() && geom && a.flyer) {
            const destSlot = shouldReorder ? a.targetSlot : a.fromSlot;
            const destIdx = a.canReorderSlot && a.movableIndices.length > 0
                ? a.movableIndices[clamp(destSlot, 0, a.movableIndices.length - 1)]
                : a.chipIndex;
            const destChip = geom.chips[destIdx];
            if (destChip) {
                const c = geom.containerRect;
                const crossOff = geom.pillCrossInContainer + (geom.iconCrossOffset ?? Math.round((geom.dockH - geom.iconSize) * 0.5));
                const tx = geom.vert ? c.x + crossOff : c.x + Math.round(destChip.baseX);
                const ty = geom.vert ? c.y + Math.round(destChip.baseX) : c.y + crossOff;
                const curX = a.flyer.translation_x;
                const curY = a.flyer.translation_y;
                const dist = Math.hypot(tx - curX, ty - curY);
                const dropMs = travelDurationMs(dist);

                clearGlassBlur(a.badge);
                try { a.badge?.destroy(); } catch {}
                a.badge = null;

                // Keep isDragging true through the handoff to the return animation.
                this._cleanupDropFlyer();
                this._dropFlyer = a.flyer;
                this._finishDrop = commitAndReveal;
                this._dropItem = a.item;
                this._active = null;

                a.flyer.remove_all_transitions();
                a.flyer.ease({
                    translation_x: tx,
                    translation_y: ty,
                    duration: dropMs,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    onComplete: () => {
                        if (this._dropFlyer !== a.flyer) return;
                        commitAndReveal();
                    },
                });
                return;
            }
        }

        this._active = null;
        this._destroyOverlay(a);
        commitAndReveal();
    }

    _commitReorder(a) {
        const raw = this._getSettingsRaw?.();
        const favs = AppFavorites.getAppFavorites();
        const items = this._getItems();
        const appsSlot = a.movableIndices.findIndex(idx => items[idx]?.entry?.kind === 'apps');

        if (a.entry.kind === 'apps') {
            try { raw?.set_int('apps-button-position', a.targetSlot); } catch {}
            return;
        }

        // Convert movable-slot indices to favorite-only positions (excluding Apps button)
        let favPos = a.targetSlot;
        if (appsSlot >= 0) {
            if (a.fromSlot < appsSlot && a.targetSlot >= appsSlot) {
                try { raw?.set_int('apps-button-position', Math.max(0, appsSlot - 1)); } catch {}
                favPos = a.targetSlot - 1;
            } else if (a.fromSlot > appsSlot && a.targetSlot <= appsSlot) {
                try { raw?.set_int('apps-button-position', appsSlot + 1); } catch {}
                favPos = a.targetSlot;
            } else if (a.targetSlot > appsSlot) {
                favPos = a.targetSlot - 1;
            }
        }
        try {
            favs.moveFavoriteToPos(a.entry.appId, Math.max(0, favPos));
        } catch (e) {
            logError(e, 'moveFavoriteToPos');
        }
    }

    _dragOpenApp(app, cfg) {
        try {
            const wins = appWindowsForConfig(app, cfg, this._monitorIndex);
            if (wins.length === 0) {
                app.activate();
            } else if (wins.every(w => w.minimized)) {
                for (const w of wins) w.unminimize();
                Main.activateWindow(wins[0]);
            } else if (app.can_open_new_window?.()) {
                app.open_new_window(-1);
            } else {
                Main.activateWindow(wins[0]);
            }
            hideOverviewSafe();
        } catch (e) {
            logError(e, 'dragOpenApp');
        }
    }

    // External Launchpad / GNOME Overview DnD & File Drops
    previewExternalAppDrag(app, stageX, stageY) {
        const cfg = this._getConfig();
        const geom = this._getGeom();
        if (!app || !geom || cfg.layoutLocked) {
            this._clearExternalPreview(false);
            return false;
        }
        const outside = this._isOutsidePill(stageX, stageY, geom);
        if (outside) {
            this._clearExternalPreview(false);
            return false;
        }
        const along = geom.vert ? stageY : stageX;
        const origin = geom.vert ? geom.containerRect.y : geom.containerRect.x;
        const localAlong = along - origin;
        const movable = this._movableIndices();
        let slot = movable.length;
        for (let i = 0; i < movable.length; i++) {
            if (localAlong < geom.chips[movable[i]].center) { slot = i; break; }
        }
        const wasExternal = this._externalSlot !== null;
        if (this._externalSlot !== slot) {
            this._externalSlot = slot;
            if (!wasExternal) this._onDragStateChange?.(true);
            this._engine.setSuppressed(true);
            const items = this._getItems();
            const step = geom.iconSize + geom.iconSpacing;
            const halfStep = step * 0.5;
            const splitChipIdx = slot < movable.length
                ? movable[slot]
                : (movable.length > 0 ? movable[movable.length - 1] + 1 : 0);
            for (let i = 0; i < items.length; i++) {
                const shift = i < splitChipIdx ? -halfStep : halfStep;
                this._engine.setDragShiftTarget(i, shift);
            }
            this._engine.setExternalPillExtra(step);
        }
        return true;
    }

    finishExternalAppDrag(app, stageX, stageY, commit) {
        const cfg = this._getConfig();
        const geom = this._getGeom();
        const slot = this._externalSlot;
        const willCommit = Boolean(commit && app && geom && !cfg.layoutLocked && slot !== null);
        if (!willCommit) {
            this._clearExternalPreview(false, true);
            return false;
        }
        this._clearExternalPreview(true, false);
        const favs = AppFavorites.getAppFavorites();
        const id = app.get_id();
        const items = this._getItems();
        const movable = this._movableIndices();
        const appsSlot = movable.findIndex(idx => items[idx]?.entry?.kind === 'apps');
        let favPos = slot;
        if (appsSlot >= 0 && slot > appsSlot) favPos = slot - 1;
        let ok = false;
        try {
            if (favs.isFavorite(id)) favs.moveFavoriteToPos(id, Math.max(0, favPos));
            else favs.addFavoriteAtPos(id, Math.max(0, favPos));
            try { this._onCommitSync?.(); } catch {}
            ok = true;
        } catch (e) {
            logError(e, 'finishExternalAppDrag');
        }
        this._onDragStateChange?.(false);
        return ok;
    }

    _clearExternalPreview(immediate = false, notify = true) {
        if (this._externalSlot === null) return;
        this._externalSlot = null;
        if (immediate) {
            this._engine?.clearDragShiftsImmediate();
        } else {
            this._engine?.clearDragTargets();
            this._engine?.setExternalPillExtra(0);
        }
        this._engine?.setSuppressed(false);
        if (notify) this._onDragStateChange?.(false);
    }

    _targetAlongOffset(targetActor, geom) {
        if (!targetActor || targetActor !== this._hitZone) return 0;
        const c = geom.containerRect;
        return geom.vert ? (targetActor.y - c.y) : (targetActor.x - c.x);
    }

    // An Overview drag may leave without delivering a drop. Never hold dock
    // state on hover. Resolve the final slot from the actual drop coordinates.
    _handleExternalOver(source) {
        if (!dragSourceApp(source)) return DND.DragMotionResult.CONTINUE;
        return this._getConfig().layoutLocked ? DND.DragMotionResult.NO_DROP : DND.DragMotionResult.COPY_DROP;
    }

    _handleExternalDrop(source, x, y, targetActor = null) {
        const app = dragSourceApp(source);
        if (app) {
            const geom = this._getGeom();
            if (!geom || this._getConfig().layoutLocked) return false;
            const along = (geom.vert ? y : x) + this._targetAlongOffset(targetActor, geom);
            const movable = this._movableIndices();
            const next = movable.findIndex(i => along < geom.chips[i].center);
            this._externalSlot = next < 0 ? movable.length : next;
            return this.finishExternalAppDrag(app, x, y, true);
        }

        // File URI drop onto Trash or an app icon
        const uris = source?._uris ?? source?.uris ?? null;
        if (Array.isArray(uris) && uris.length > 0) {
            const geom = this._getGeom();
            if (!geom) return false;
            const off = this._targetAlongOffset(targetActor, geom);
            const idx = this._engine.pickChip((geom.vert ? y : x) + off);
            const target = this._getItems()[idx]?.entry;
            if (target?.kind === 'trash') {
                for (const uri of uris) {
                    try { trashFileAsync(Gio.File.new_for_uri(uri)).catch(() => {}); } catch {}
                }
                return true;
            }
            if (target?.kind === 'app' && target.app) {
                try {
                    const files = uris.map(u => Gio.File.new_for_uri(u));
                    target.app.get_app_info?.()?.launch(files, null);
                    return true;
                } catch {}
            }
        }
        return false;
    }

    _destroyOverlay(a) {
        clearGlassBlur(a.badge);
        try { a.flyer?.destroy(); } catch {}
        try { a.badge?.destroy(); } catch {}
    }

    cancel() {
        const wasDropping = Boolean(this._dropFlyer);
        const hadExternal = this._externalSlot !== null;
        this._pending = null;
        if (hadExternal) this._clearExternalPreview(true, !this._active);
        this._cleanupDropFlyer();
        this._detachStageCapture();
        this._modal.destroy(Main);
        if (!this._active) {
            if (wasDropping && !hadExternal) {
                this._engine?.clearDragShiftsImmediate();
                this._engine?.setSuppressed(false);
                this._onDragStateChange?.(false);
            }
            return;
        }
        const a = this._active;
        this._active = null;
        this._engine?.clearDragShiftsImmediate();
        a.item.isDragging = false;
        this._destroyOverlay(a);
        this._engine?.setSuppressed(false);
        this._onDragStateChange?.(false);
    }

    destroy() {
        this._clearExternalPreview(true, false);
        this.cancel();
        this._timers.removeAll();
        setDropDelegate(this._container, null);
        if (this._hitZone) setDropDelegate(this._hitZone, null);
        this._container = null;
        this._hitZone = null;
        this._engine = null;
        this._getConfig = null;
        this._getSettingsRaw = null;
        this._getGeom = null;
        this._getItems = null;
        this._onCommitSync = null;
        this._onCancelPress = null;
        this._onDragStateChange = null;
    }
}
