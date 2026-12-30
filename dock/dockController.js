// One controller per monitor coordinates Shell chrome, input, layout and popups.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { addChromeSafe, trackChromeSafe, eventTargetActor, hideOverviewSafe, monitorInFullscreen, overviewDash } from '../compat/shell.js';
import { bindGlassStyle, buildSurfaceStyle, clearGlassBlur, setGlassBlur, surfaceBlurFlags } from '../core/blur.js';
import {
    SignalGroup,
    TimeoutGroup,
    animationsEnabled,
    appWindowsForConfig,
    getFocusedAppSafe,
    hasActiveAquaModal,
    launchUri,
    logError,
    syncMotionStyle,
} from '../core/utils.js';
import { computeDockGeometry, restingIconStageRect } from '../math/layout.js';
import { downloadsDir } from '../services/fileService.js';

import { AnimationEngine } from './animationEngine.js';
import { AutohideController } from './autohide.js';
import { DockItem } from './dockItem.js';
import { DragController } from './dragManager.js';
import { MenuController } from './menu.js';
import { PreviewController } from './previews.js';
import { TooltipController } from './tooltip.js';

const LAUNCH_LOCK_US = 1000 * 1000;
const LONG_PRESS_MENU_MS = 500; // Authentic macOS popup-delay (dock.rs HOLD = 500ms)

export class DockController {
    constructor({
        monitorIndex,
        manageDash,
        getConfig,
        getSettingsRaw,
        onFlushSettings = null,
        appTracker,
        dodgeWindows,
        onToggleLauncher,
        onOpenFolderStack,
        onDockAnchorMoved,
        isStackOpen,
        isStackHolding = null,
    }) {
        this._monitorIndex = monitorIndex;
        this._manageDash = Boolean(manageDash);
        this._getConfig = getConfig;
        this._getSettingsRaw = getSettingsRaw;
        this._onFlushSettings = onFlushSettings;
        this._appTracker = appTracker;
        this._onToggleLauncher = onToggleLauncher;
        this._onOpenFolderStack = onOpenFolderStack;
        this._onDockAnchorMoved = onDockAnchorMoved;
        this._isStackOpen = isStackOpen;
        this._isStackHolding = isStackHolding ?? isStackOpen;

        this._signals = new SignalGroup();
        this._timers = new TimeoutGroup();
        this._dashSignals = new SignalGroup();

        this._entries = [];
        this._items = [];           // Parallel array matching geom.chips (DockItem or separator/spacer Widget)
        this._itemMap = new Map();
        this._exiting = new Map();
        this._geom = null;
        this._hoveredIndex = -1;
        this._leavingTooltipIdx = -1;
        this._lastPointerAlong = null;
        this._lastStageX = NaN;
        this._lastStageY = NaN;
        this._previewSnapRect = null;
        this._needPreviewRearm = false;
        this._focusedIndex = -1;
        this._focusStageCaptureId = 0;
        this._scrollAccum = 0;
        this._lastLaunchId = '';
        this._lastLaunchUs = 0;
        this._genieRects = new Map(); // chip.key -> reusable Mtk.Rectangle
        this._lastBlurOn = null;
        this._lastDashReserveH = -1;
        this._cachedTopInset = 0;
        this._pressedItem = null;
        this._menuActiveItem = null;
        this._menuTargetIdx = -1;
        this._menuGliding = false;
        this._settled = false;
        this._disposed = false;

        this._buildChrome();
        this._buildSubsystems(dodgeWindows);
        this._connectEvents();
        if (this._manageDash) this._hideStockDash();

        this._autohideConfigured = false;
        this.syncEntries(true);
        this._settled = true;
    }

    get monitorIndex() { return this._monitorIndex; }
    get container() { return this._container; }
    get pillHost() { return this._pillHost; }
    get dragController() { return this._drag; }
    get isHidden() { return Boolean(this._autohide?.isHidden); }

    revealForExternalDrag() {
        this._autohide?.revealNow?.();
    }

    finishExternalDragReveal() {
        this._autohide?.evaluate?.(false);
    }

    _getMonitor() {
        const monitors = Main.layoutManager?.monitors;
        const mon = monitors?.[this._monitorIndex] ?? Main.layoutManager?.primaryMonitor;
        if (!mon) return null;
        let topInset = 0;
        try {
            if (mon === Main.layoutManager.primaryMonitor) {
                if (Main.panel?.visible && Main.panel.height > 0) {
                    this._cachedTopInset = Main.panel.height;
                    topInset = this._cachedTopInset;
                } else if (monitorInFullscreen(this._monitorIndex)) {
                    // Keep steady topInset while panel temporarily hides in fullscreen
                    topInset = this._cachedTopInset;
                }
            }
        } catch {}
        return {
            index: mon.index,
            x: mon.x,
            y: mon.y,
            width: mon.width,
            height: mon.height,
            topInset,
        };
    }

    _buildChrome() {
        const cfg = this._getConfig();

        // Keep the unused space on either side of the pill click-through.
        this._hitZone = new St.Widget({
            name: 'aquaHitZone',
            reactive: true,
            opacity: 0,
        });

        // Isolate the backdrop so Blur My Shell skips all icon descendants on resize.
        this._pillHost = new St.Widget({
            name: 'aquaDockPillHost',
            style_class: 'aqua-dock-container',
            reactive: false,
            clip_to_allocation: false,
            layout_manager: new Clutter.FixedLayout(),
        });

        this._pill = new St.Widget({
            name: 'aquaDockPill',
            style_class: 'aqua-pill',
            reactive: false,
        });
        setGlassBlur(this._pill, surfaceBlurFlags(cfg).dock, true);
        this._pillHost.add_child(this._pill);

        // Keep the icons outside the glass surface to avoid extra blur updates.
        this._container = new St.Widget({
            name: 'aquaDockContainer',
            style_class: 'aqua-dock-container',
            reactive: false,
            clip_to_allocation: false,
            layout_manager: new Clutter.FixedLayout(),
        });

        syncMotionStyle(this._container);
        this._iconLayer = new St.Widget({
            name: 'aquaDockIcons',
            reactive: false,
            clip_to_allocation: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        this._container.add_child(this._iconLayer);

        this._magZone = new St.Widget({
            name: 'aquaMagZone',
            reactive: true,
            opacity: 0,
            visible: false,
        });

        this._strut = null;

        // Shell may show hidden input zones on fullscreen changes if trackFullscreen is set.
        const trackFs = !cfg.revealInFullscreen;
        addChromeSafe(this._pillHost, {
            affectsInputRegion: false,
            trackFullscreen: trackFs,
        });
        addChromeSafe(this._container, {
            affectsInputRegion: false,
            trackFullscreen: trackFs,
        });
        addChromeSafe(this._hitZone, {
            affectsInputRegion: true,
            trackFullscreen: false,
        });
        addChromeSafe(this._magZone, {
            affectsInputRegion: true,
            trackFullscreen: false,
        });
        this._syncChromeStacking();
    }

    _syncChromeStacking() {
        const parent = this._container?.get_parent?.();
        if (!parent) return;
        try {
            if (this._pillHost?.get_parent?.() === parent)
                parent.set_child_above_sibling(this._container, this._pillHost);
            if (this._hitZone?.get_parent?.() === parent)
                parent.set_child_above_sibling(this._hitZone, this._container);
            if (this._magZone?.get_parent?.() === parent)
                parent.set_child_above_sibling(this._magZone, this._hitZone ?? this._container);
        } catch {}
    }

    _buildSubsystems(dodgeWindows) {
        this._tooltip = new TooltipController(this._getConfig, () => this._getMonitor(),
            () => this._schedulePreviewIfReady());

        this._engine = new AnimationEngine({
            container: this._container,
            pill: this._pill,
            hitZone: this._hitZone,
            magZone: this._magZone,
            getConfig: this._getConfig,
            onFrame: () => { if (!this._disposed) this._syncHoverAnchors(); },
            onSettled: () => { if (!this._disposed) this._autohide?.onMagnificationSettled(); },
            onMotionSettled: () => {
                if (this._disposed) return;
                if (this._menuGliding && this._menu.isOpen) {
                    this._menuGliding = false;
                    this._engine.holdIndex(-1);
                    this._engine.setFrozen(true);
                    return;
                }
                this._schedulePreviewIfReady();
            },
        });

        this._previews = new PreviewController({
            monitorIndex: this._monitorIndex,
            getConfig: this._getConfig,
            getMonitor: () => this._getMonitor(),
            onVisibilityChange: open => {
                if (!open) this._autohide?.evaluate(false);
            },
        });

        this._menu = new MenuController({
            monitorIndex: this._monitorIndex,
            getConfig: this._getConfig,
            getSettingsRaw: this._getSettingsRaw,
            onOpenLauncher: () => this._onToggleLauncher?.(this._monitorIndex),
            onLaunchApp: (app, key) => this._launchApp(app, key),
            onHoldItem: (idx, item, forceGlide = false) => {
                if (this._disposed) return;
                this._tooltip.hide(true);
                this._previews.hide(true);
                this._clearPressed();
                const switching = Boolean(this._menuActiveItem && this._menuActiveItem !== item);
                if (switching)
                    this._menuActiveItem.setMenuActive?.(false);
                this._menuActiveItem = item ?? null;
                this._menuActiveItem?.setMenuActive?.(true);
                this._menuTargetIdx = idx;
                this._engine.settleBouncesImmediate();
                if ((switching || forceGlide) && animationsEnabled() && idx >= 0) {
                    // Follow the new anchor until the magnification settles.
                    this._menuGliding = true;
                    this._engine.setFrozen(false);
                    this._engine.holdIndex(idx);
                } else {
                    this._menuGliding = false;
                    this._engine.setFrozen(true);
                }
            },
            onReleaseHold: () => {
                if (this._disposed) return;
                this._menuGliding = false;
                this._menuTargetIdx = -1;
                this._menuActiveItem?.setMenuActive?.(false);
                this._menuActiveItem = null;
                this._engine.setFrozen(false);
                if (this._focusedIndex >= 0) {
                    this._setFocusedIndex(this._focusedIndex);
                } else {
                    this._engine.holdIndex(-1);
                    this._hoveredIndex = -1;
                    this._reconcilePointerAfterMenu(true);
                }
                this._autohide?.evaluate(false);
            },
            onSwitchMenuItem: (sx, sy) => (this._disposed ? false : this._switchMenuAt(sx, sy)),
        });

        this._drag = new DragController({
            container: this._container,
            hitZone: this._hitZone,
            monitorIndex: this._monitorIndex,
            getConfig: this._getConfig,
            getSettingsRaw: this._getSettingsRaw,
            getGeom: () => this._geom,
            getItems: () => this._items,
            engine: this._engine,
            onCancelPress: () => this._clearPressed(),
            onCommitSync: () => {
                if (this._disposed) return;
                try { this._onFlushSettings?.(); } catch {}
                this.syncEntries(true);
            },
            onDragStateChange: dragging => {
                if (this._disposed) return;
                if (dragging) {
                    this._timers.cancel('menu-grace');
                    this._clearPressed();
                    this._hoveredIndex = -1;
                    this._leavingTooltipIdx = -1;
                    this._lastPointerAlong = null;
                    this._lastStageX = NaN;
                    this._lastStageY = NaN;
                    this._previewSnapRect = null;
                    this._needPreviewRearm = false;
                    this._tooltip.hide(true);
                    this._previews.hide(true);
                    this._menu.close(true);
                } else {
                    this._autohide?.evaluate(false);
                    this.reconcilePointer();
                }
            },
        });

        this._autohide = new AutohideController({
            dodgeWindows,
            monitorIndex: this._monitorIndex,
            container: this._container,
            pillHost: this._pillHost,
            hitZone: this._hitZone,
            getConfig: this._getConfig,
            getGeom: () => this._geom,
            isHoldOpen: () => this._menu.isOpen || this._previews.isOpen ||
                this._drag.isDragging || this._focusedIndex >= 0 || Boolean(this._isStackHolding?.()),
            isMagnifying: () => this._engine.isMagnifying,
            onVisibilityChange: hidden => {
                if (hidden) {
                    this._tooltip.hide(true);
                    this._previews.hide(true);
                    this._engine.snapToRest();
                    this._engine.forceHideMagZone();
                } else {
                    // A stationary pointer can reveal the dock without sending a motion event.
                    this.reconcilePointer();
                }
            },
            onRevealProgress: () => this._syncHoverAnchors(),
            onRevealSettled: () => this._syncHoverAnchors(),
        });
    }

    _connectEvents() {
        const onEnter = (_a, ev) => {
            if (!this._disposed && !this._drag.isDragging && !this._engine.isFrozen && !this._isStackOpen?.()) {
                try {
                    let sx, sy;
                    if (ev?.get_coords) {
                        const [ex, ey] = ev.get_coords();
                        if (this._isPointInDockZones(ex, ey)) [sx, sy] = [ex, ey];
                    }
                    if (!Number.isFinite(sx) || !Number.isFinite(sy))
                        [sx, sy] = global.get_pointer();
                    this._handlePointerMove(sx, sy);
                } catch {}
            }
            return Clutter.EVENT_PROPAGATE;
        };
        const onMotion = (_a, ev) => {
            if (this._drag.isDragging) return Clutter.EVENT_PROPAGATE;
            const [sx, sy] = ev.get_coords();
            this._handlePointerMove(sx, sy);
            return Clutter.EVENT_PROPAGATE;
        };
        const onLeave = (_a, ev) => {
            if (this._disposed || !this._container?.get_stage?.())
                return Clutter.EVENT_PROPAGATE;
            const related = ev?.get_related?.();
            if (related === this._hitZone || related === this._magZone)
                return Clutter.EVENT_PROPAGATE;
            try {
                const [px, py] = global.get_pointer();
                const top = global.stage?.get_actor_at_pos?.(Clutter.PickMode.REACTIVE, px, py);
                if (top === this._hitZone || top === this._magZone)
                    return Clutter.EVENT_PROPAGATE;
                // At fractional scales the last display pixel can fall outside the pick area.
                if (this._isPointInDockZones(px, py) &&
                    ((Main.modalCount ?? 0) === 0 || hasActiveAquaModal() || Boolean(Main.overview?.visible)))
                    return Clutter.EVENT_PROPAGATE;
            } catch {}
            this._handlePointerLeave();
            return Clutter.EVENT_PROPAGATE;
        };
        const onPress = (_a, ev) => this._handleButtonPress(ev);
        const onRelease = (_a, ev) => this._handleButtonRelease(ev);
        const onScroll = (_a, ev) => this._handleScroll(ev);

        this._signals.connect(this._container, 'destroy', () => {
            this._autohide?.destroy();
            this._timers.removeAll();
            this._disposed = true;
            this._engine?.destroy();
        });

        for (const zone of [this._hitZone, this._magZone]) {
            this._signals.connect(zone, 'enter-event', onEnter);
            this._signals.connect(zone, 'motion-event', onMotion);
            this._signals.connect(zone, 'leave-event', onLeave);
            this._signals.connect(zone, 'button-press-event', onPress);
            this._signals.connect(zone, 'button-release-event', onRelease);
            this._signals.connect(zone, 'scroll-event', onScroll);
        }

        // Grabs can swallow leave events. Check after the grab owner has updated
        // Shell's modal count, without waking a timer while the pointer is still.
        this._signals.connect(global.stage, 'notify::is-grabbed', () => {
            if (this._lastPointerAlong !== null && !this._engine.isFrozen)
                this._timers.addBeforeRedraw(() => this._verifyPointerOrLeave(), 'verify-grab');
        });
        if (global.display) {
            this._signals.connect(global.display, 'workareas-changed', () => {
                if (monitorInFullscreen(this._monitorIndex)) return;
                this._timers.addOnce(50, () => {
                    if (!monitorInFullscreen(this._monitorIndex)) this.relayout();
                }, 'workarea');
            });
            this._signals.connect(global.display, 'window-created', (_d, win) => {
                this._timers.addIdle(() => this._syncWindowGenieGeometry(win));
            });
        }
        if (Main.overview) {
            this._signals.connect(Main.overview, 'showing', () => {
                this._verifyPointerOrLeave();
                this._syncOverviewDashClearance();
                this._pillHost?.get_parent?.()?.set_child_above_sibling(this._pillHost, null);
                this._container.get_parent()?.set_child_above_sibling(this._container, null);
                this._syncChromeStacking();
                this._autohide.evaluate(false);
            });
            this._signals.connect(Main.overview, 'hiding', () => {
                this._verifyPointerOrLeave();
            });
            this._signals.connect(Main.overview, 'hidden', () => {
                this.reconcilePointer();
            });
        }
        if (global.workspace_manager) {
            this._signals.connect(global.workspace_manager, 'active-workspace-changed', () => {
                this._verifyPointerOrLeave();
            });
        }
    }

    // Entry Sync, Layout & Liquid Glass Styling
    syncEntries(structural = true) {
        if (this._disposed || !this._container?.get_stage?.()) return;
        const cfg = this._getConfig();
        const entries = this._appTracker.getEntries(this._monitorIndex);

        const prevEntries = this._entries;
        const sameStructure =
            entries.length === prevEntries.length &&
            entries.every((e, i) => e.key === prevEntries[i].key && e.kind === prevEntries[i].kind);

        if (!sameStructure) {
            this._drag.onItemsChanging(entries);
            const focused = prevEntries[this._focusedIndex];
            if (focused) {
                const next = entries.findIndex(entry => entry.key === focused.key);
                if (next < 0) this._exitFocus();
                else this._focusedIndex = next;
            }
            if (this._pressedItem) {
                this._pressedIndex = entries.findIndex(entry => entry.key === this._pressedItem.entry.key);
                if (this._pressedIndex < 0) this._clearPressed();
            }
        }
        this._entries = entries;

        if (sameStructure && this._geom) {
            let needGenie = Boolean(structural);
            for (let i = 0; i < entries.length; i++) {
                const actor = this._items[i];
                if (actor instanceof DockItem) {
                    if (entries[i].windowCount !== prevEntries[i].windowCount)
                        needGenie = true;
                    actor.updateEntry(entries[i], cfg);
                    if (entries[i].windowCount > 0)
                        this._engine.finishLaunch(entries[i].key);
                }
            }
            if (needGenie) this._updateAllGenieGeometry();
            return;
        }

        this._rebuildItems(entries, cfg);
        this.relayout(Boolean(this._settled && !this._drag.isDragging));
    }

    _clearExiting() {
        for (const item of this._exiting.values()) item.destroy();
        this._exiting.clear();
    }

    _rebuildItems(entries, cfg) {
        const nextKeys = new Set(entries.map(e => e.key));
        const animate = this._settled && animationsEnabled() && !this._drag.isDragging && !this._engine.isFrozen;
        for (const [key, item] of this._itemMap) {
            if (nextKeys.has(key)) continue;
            if (this._menuActiveItem === item) this._menu.close(true);
            this._itemMap.delete(key);
            if (animate && item.mapped && !item.isDragging) {
                this._exiting.set(key, item);
                item.playExit(() => {
                    this._exiting.delete(key);
                    item.destroy();
                });
            } else {
                item.destroy();
            }
        }

        // Retained tiles stay mapped so their menus keep the same anchor.
        for (const child of this._iconLayer.get_children()) {
            if (!(child instanceof DockItem)) {
                this._iconLayer.remove_child(child);
                try { child.destroy(); } catch {}
            }
        }

        this._items = new Array(entries.length);
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            let actor;
            if (entry.kind === 'separator') {
                actor = new St.Widget({
                    style_class: 'aqua-separator',
                    reactive: false,
                });
                this._iconLayer.add_child(actor);
            } else if (entry.kind === 'spacer') {
                actor = new St.Widget({
                    style_class: 'aqua-spacer',
                    reactive: false,
                });
                this._iconLayer.add_child(actor);
            } else {
                const returning = this._exiting.get(entry.key);
                actor = this._itemMap.get(entry.key) ?? returning;
                if (actor) {
                    actor.updateEntry(entry, cfg);
                } else {
                    actor = new DockItem(entry, cfg, cfg.iconSize);
                    this._iconLayer.add_child(actor);
                }
                if (!this._itemMap.has(entry.key)) {
                    this._exiting.delete(entry.key);
                    this._itemMap.set(entry.key, actor);
                    if (this._settled) actor.playEntrance(Boolean(returning));
                }
            }
            this._iconLayer.set_child_at_index(actor, i);
            this._items[i] = actor;
        }
    }

    relayout(animateLayout = false) {
        const mon = this._getMonitor();
        if (!mon) return;
        const cfg = this._getConfig();

        const animate = animateLayout && this._settled && animationsEnabled() &&
            !this._drag.isDragging && !this._engine.isFrozen && this._geom?.position === cfg.position;
        const previous = animate ? this._engine.snapshotLayout() : null;

        const geom = computeDockGeometry(this._entries, cfg, mon);
        const c = geom.containerRect;
        const old = this._geom?.containerRect;
        // Keep outgoing tiles in place as the parent shrinks around the new row.
        for (const item of this._exiting.values())
            item.set_position(item.x + old.x - c.x, item.y + old.y - c.y);
        this._geom = geom;

        this._pillHost?.set_position(c.x, c.y);
        this._pillHost?.set_size(c.w, c.h);
        this._container.set_position(c.x, c.y);
        this._container.set_size(c.w, c.h);
        this._iconLayer.set_position(0, 0);
        this._iconLayer.set_size(c.w, c.h);

        // The engine owns the pill size, translation and matching input region.
        if (geom.vert) this._pill.set_position(geom.pillCrossInContainer, 0);
        else this._pill.set_position(0, geom.pillCrossInContainer);
        this._applyPillStyle(cfg, geom);

        const crossPad = geom.pillCrossInContainer + (geom.iconCrossOffset ?? Math.round((geom.dockH - geom.iconSize) * 0.5));
        for (let i = 0; i < geom.chips.length; i++) {
            const chip = geom.chips[i];
            const actor = this._items[i];
            if (!actor) continue;

            if (chip.kind === 'separator') {
                const inset = Math.ceil(geom.dockH * 0.125);
                const lineLen = Math.max(18, geom.dockH - 2 * inset);
                const lineCross = geom.pillCrossInContainer + inset;
                if (geom.vert) {
                    actor.set_size(lineLen, 1);
                    actor.set_position(lineCross, Math.floor(chip.center));
                } else {
                    actor.set_size(1, lineLen);
                    actor.set_position(Math.floor(chip.center), lineCross);
                }
            } else if (chip.kind === 'spacer') {
                actor.set_size(geom.vert ? geom.dockH : chip.w, geom.vert ? chip.w : geom.dockH);
                actor.set_position(geom.vert ? geom.pillCrossInContainer : chip.baseX,
                    geom.vert ? chip.baseX : geom.pillCrossInContainer);
            } else if (actor instanceof DockItem) {
                actor.configureGeometry(geom.iconSize, cfg, geom);
                if (geom.vert) actor.set_position(crossPad, Math.round(chip.baseX));
                else actor.set_position(Math.round(chip.baseX), crossPad);
            }
        }

        this._syncStrut(cfg, geom);
        this._syncOverviewDashClearance();
        this._hoveredIndex = -1;
        this._leavingTooltipIdx = -1;
        if (this._lastPointerAlong !== null && Number.isFinite(this._lastStageX) && Number.isFinite(this._lastStageY)) {
            this._lastPointerAlong = this._pointerAlong(this._lastStageX, this._lastStageY);
            this._engine.retargetPointer(this._lastPointerAlong);
        }
        this._engine.setModel(geom, this._items);
        if (previous) this._engine.glideFrom(previous);
        if (!this._autohideConfigured) {
            this._autohideConfigured = true;
            this._autohide.configure();
        } else {
            this._autohide.updateGeometry();
        }
        this._updateAllGenieGeometry();
        this._onDockAnchorMoved?.(this);
        if (this._lastPointerAlong !== null && !this._engine.isFrozen && !this._drag.isDragging)
            this._syncHoverAnchors();
    }

    _applyPillStyle(cfg, geom) {
        const blurOn = surfaceBlurFlags(cfg).dock;
        const wasBlurOn = this._lastBlurOn;
        this._lastBlurOn = blurOn;

        setGlassBlur(this._pill, blurOn);
        if (wasBlurOn !== null && wasBlurOn !== blurOn) {
            // Blur My Shell discovers opt-in surfaces on child-added. Remap only
            // the background, leaving input, icon transitions and menus attached.
            Main.layoutManager.removeChrome(this._pillHost);
            addChromeSafe(this._pillHost, { affectsInputRegion: false, trackFullscreen: !cfg.revealInFullscreen });
            const parent = this._container.get_parent();
            parent.set_child_below_sibling(this._pillHost, this._container);
        }

        if (cfg.highContrast) this._container.add_style_class_name('aqua-high-contrast');
        else this._container.remove_style_class_name('aqua-high-contrast');

        bindGlassStyle(this._pill, (_blurred, mode) => buildSurfaceStyle(mode, {
            highContrast: cfg.highContrast,
            blurOn,
            color: cfg.pillColor,
            opacity: cfg.bgOpacity,
            radius: geom.dockRadius,
            borderColor: cfg.borderColor,
            borderWidth: cfg.borderWidth,
        }));
    }

    _updateFullscreenTracking() {
        const trackFullscreen = !this._getConfig().revealInFullscreen;
        // Keep actors mapped when changing Shell's fullscreen policy.
        for (const actor of [this._pillHost, this._container]) {
            Main.layoutManager.untrackChrome(actor);
            trackChromeSafe(actor, {affectsInputRegion: false, trackFullscreen});
        }
    }

    _syncStrut(cfg, geom) {
        const needStrut = cfg.autoHideMode === 'never';
        if (!needStrut) {
            if (this._strut) {
                try { Main.layoutManager.removeChrome(this._strut); } catch {}
                try { this._strut.destroy(); } catch {}
                this._strut = null;
            }
            return;
        }
        if (!this._strut) {
            this._strut = new St.Widget({ name: 'aquaDockStrut', reactive: false, opacity: 0 });
            addChromeSafe(this._strut, {
                affectsStruts: true,
                affectsInputRegion: false,
                trackFullscreen: true,
            });
        }
        const mon = geom.monitor;
        const topInset = mon.topInset ?? 0;
        const t = geom.strutThickness;
        if (geom.position === 'left') {
            this._strut.set_position(mon.x, mon.y + topInset);
            this._strut.set_size(t, Math.max(1, mon.height - topInset));
        } else if (geom.position === 'right') {
            this._strut.set_position(mon.x + mon.width - t, mon.y + topInset);
            this._strut.set_size(t, Math.max(1, mon.height - topInset));
        } else {
            this._strut.set_position(mon.x, mon.y + mon.height - t);
            this._strut.set_size(mon.width, t);
        }
    }

    // Live settings
    applySettings(cfg, change) {
        const keys = change.keys ?? new Set();
        let didRelayout = false;

        if (keys.has('reduce-motion')) {
            syncMotionStyle(this._container);
            if (!animationsEnabled()) {
                this._autohide.settleMotion();
                this._drag.settleMotion();
                this._clearExiting();
                for (const item of this._itemMap.values()) item.stopAllAnimations();
            }
        }

        if (change.entries) {
            const prevLen = this._entries.length;
            this.syncEntries(true);
            if (this._entries.length !== prevLen) didRelayout = true;
        }
        if (change.autohide) {
            if (keys.has('reveal-in-fullscreen'))
                this._updateFullscreenTracking();
            const needAutohideReconfig =
                keys.has('auto-hide-mode') ||
                keys.has('show-autohide-handle') ||
                keys.has('reveal-in-fullscreen') ||
                keys.has('pressure-sense') ||
                keys.has('pressure-sense-sensitivity');
            if (needAutohideReconfig) {
                this._autohide.configure();
                if (this._geom) this._syncStrut(cfg, this._geom);
            }
        }
        if (change.geometry) {
            this.relayout(false);
            didRelayout = true;
        } else {
            if (change.style && this._geom) {
                this._geom.dockRadius = Math.min(
                    Math.round(this._geom.dockH * 0.5),
                    Math.round(cfg.dockRadius * this._geom.shrink)
                );
                this._applyPillStyle(cfg, this._geom);
            }
            if (change.indicators && this._geom) {
                for (let i = 0; i < this._entries.length; i++) {
                    const actor = this._items[i];
                    if (actor instanceof DockItem)
                        actor.updateEntry(this._entries[i], cfg);
                }
            }
            if (change.magnification) {
                const mon = this._getMonitor();
                const nextGeom = mon ? computeDockGeometry(this._entries, cfg, mon) : null;
                const g = this._geom;
                if (!g || !nextGeom ||
                    nextGeom.iconSize !== g.iconSize ||
                    nextGeom.pillOffset !== g.pillOffset ||
                    nextGeom.pillLen !== g.pillLen ||
                    nextGeom.containerRect.w !== g.containerRect.w ||
                    nextGeom.containerRect.h !== g.containerRect.h) {
                    this.relayout(false);
                    didRelayout = true;
                } else {
                    this._engine.updateMagZoneRect(nextGeom.magZoneRect);
                    for (const actor of this._items) {
                        if (actor instanceof DockItem)
                            actor.configureGeometry(g.iconSize, cfg, g);
                    }
                    this._syncOverviewDashClearance();
                    this._engine.notifyConfigChanged();
                }
            }
        }
        if (change.popups) {
            this._tooltip.applyStyle();
            this._menu.applySettings(cfg);
            this._previews.applySettings(cfg, keys);
            if (keys.has('downloads-sort') || keys.has('downloads-max-files') ||
                keys.has('use-folder-metadata-icons'))
                this.refreshFolderStacks(cfg);
        }
        if (change.motion && (!didRelayout || keys.has('reduce-motion'))) {
            this._engine.notifyConfigChanged();
            this._updateAllGenieGeometry();
        }
    }

    bounceApp(appId, mode = 'attention') {
        const key = `app:${appId}`;
        if (this._itemMap.has(key))
            this._engine.startBounce(key, mode);
    }

    bounceDownloads() {
        if (this._itemMap.has('downloads'))
            this._engine.startBounce('downloads', 'stack');
    }

    bounceTrash() {
        if (this._itemMap.has('trash'))
            this._engine.startBounce('trash', 'once');
    }

    refreshFolderStacks(cfgOverride = null, uri = null) {
        const cfg = cfgOverride ?? this._getConfig();
        for (const item of this._itemMap.values()) {
            if (item.entry?.stackIcon && (!uri || item.entry.uri === uri))
                item.refreshStackPreview(cfg);
        }
    }

    onFullscreenChanged(inFullscreen) {
        if (this._disposed) return;
        const cfg = this._getConfig();
        if (inFullscreen && !cfg.revealInFullscreen) {
            this._timers.cancel('menu-grace');
            this._clearPressed();
            this._exitFocus();
            this._drag.cancel();
            this._menu.close(true);
            this._tooltip.hide(true, true);
            this._previews.hide(true);
            this._lastPointerAlong = null;
            this._lastStageX = NaN;
            this._lastStageY = NaN;
            this._previewSnapRect = null;
            this._hoveredIndex = -1;
            this._engine.setFrozen(false);
            this._engine.snapToRest();
            this._engine.forceHideMagZone();
            this._autohide.setHovered(false);
            this._autohide.evaluate(true);
            if (cfg.autoHideMode === 'never')
                this._autohide.setFullscreenHidden(true);
        } else if (!inFullscreen) {
            if (cfg.autoHideMode === 'never')
                this._autohide.setFullscreenHidden(false);
            else
                this._autohide.evaluate(false);
            this.reconcilePointer();
        }
    }

    onStackVisibilityChanged(open, phase = open ? 'open' : 'closed') {
        if (this._disposed || !this._geom) return;
        if (open) {
            // Free the input region above the dock for the bottom row of the stack.
            this._timers.cancel('menu-grace');
            this._clearPressed();
            this._menu.close(true);
            this._tooltip.hide(true);
            this._previews.hide(true);
            this._engine.settleBouncesImmediate();
            this._engine.setFrozen(true);
            this._engine.forceHideMagZone();
            return;
        }
        if (phase === 'dismissing') {
            // Accept new input as soon as dismissal starts.
            this._engine.setFrozen(false);
            this._reconcilePointerAfterMenu(false);
            return;
        }
        if (this._engine.isFrozen && !this._menu.isOpen)
            this._engine.setFrozen(false);
        if (!this._menu.isOpen && !this._engine.isFrozen) {
            this._hoveredIndex = -1;
            this._reconcilePointerAfterMenu(false);
        }
        this._autohide?.evaluate(false);
    }

    getDownloadsAnchor() {
        const item = this._itemMap.get('downloads');
        if (!item || !this._geom) return null;
        const idx = this._items.indexOf(item);
        return idx >= 0 ? { item, rect: this._engine.getChipVisualRect(idx) } : null;
    }

    getStackAnchorRect(item) {
        if (!this._geom || !item) return null;
        const idx = this._items.indexOf(item);
        if (idx < 0) return null;
        const live = this._engine.getChipVisualRect(idx);
        const pr = this._geom.pillRect;
        if (!live || !pr) return null;
        // Reserve space for the visible icon and the pill behind it.
        if (this._geom.vert) {
            if (this._geom.position === 'left') {
                return {
                    x: pr.x,
                    y: live.y,
                    w: Math.max(pr.w, live.x + live.w - pr.x),
                    h: live.h,
                };
            }
            const leftX = Math.min(pr.x, live.x);
            return {
                x: leftX,
                y: live.y,
                w: pr.x + pr.w - leftX,
                h: live.h,
            };
        }
        return {
            x: live.x,
            y: Math.min(pr.y, live.y),
            w: live.w,
            h: pr.h,
        };
    }

    // Pointer, Click, Scroll & Keyboard Interactions
    _pointerAlong(stageX, stageY) {
        if (!this._geom) return 0;
        const c = this._geom.containerRect;
        return this._geom.vert ? (stageY - c.y) : (stageX - c.x);
    }

    _indexOfKey(key) {
        if (!key) return -1;
        const item = this._itemMap.get(key);
        return item ? this._items.indexOf(item) : -1;
    }

    _getPreviewAnchor(idxOrKey) {
        const idx = typeof idxOrKey === 'string' ? this._indexOfKey(idxOrKey) : idxOrKey;
        const chipRect = this._engine.getChipVisualRect(idx);
        if (!chipRect) return null;
        return {
            chipRect,
            tooltipRect: this._tooltip.getVisualRect(),
        };
    }

    _schedulePreviewIfReady() {
        const cfg = this._getConfig();
        if (!cfg?.showPreviews || !cfg.showTooltip || this._menu.isOpen || this._isStackOpen?.() || this._pressedItem || this._drag.isDragging)
            return;
        // Never abort an in-progress hide grace timer triggered by icon motion
        if (this._previews.isHiding) return;
        if (this._engine.isMotionActive) {
            this._previews.cancelPending();
            return;
        }
        const idx = this._hoveredIndex;
        if (idx < 0) return;
        const actor = this._items[idx];
        if (!(actor instanceof DockItem) || actor.entry.kind !== 'app' || !actor.entry.running) {
            this._previews.scheduleHide();
            return;
        }
        const itemKey = actor.entry.key;
        const tipRect = this._tooltip.getVisualRect();
        const chipRect = this._engine.getChipVisualRect(idx);
        if (!tipRect || !chipRect) return;
        this._previewSnapRect = { x: chipRect.x, y: chipRect.y, w: chipRect.w, h: chipRect.h };

        this._previews.schedule(
            actor.entry.app,
            () => this._getPreviewAnchor(itemKey),
            () => {
                const liveIdx = this._indexOfKey(itemKey);
                if (liveIdx < 0 || this._engine.isMotionActive || this._hoveredIndex !== liveIdx) return false;
                if (this._menu.isOpen || this._isStackOpen?.() || this._pressedItem || this._drag.isDragging) return false;
                const liveTip = this._tooltip.getVisualRect();
                const liveChip = this._engine.getChipVisualRect(liveIdx);
                if (!liveTip || !liveChip || !this._previewSnapRect) return false;
                const s = this._previewSnapRect;
                return Math.abs(liveChip.x - s.x) <= 0.5 &&
                    Math.abs(liveChip.y - s.y) <= 0.5 &&
                    Math.abs(liveChip.w - s.w) <= 0.5;
            }
        );
    }

    // Track the full wave height above the pill, while respecting both ends.
    _isPointInLiveDock(stageX, stageY) {
        const g = this._geom;
        if (!g) return false;
        const c = g.containerRect;
        const along = g.vert ? (stageY - c.y) : (stageX - c.x);
        if (!this._engine.containsAlong(along))
            return false;

        const pos = g.position || 'bottom';
        if (pos === 'left') {
            if (stageX >= c.x - 2 && stageX <= c.x + c.w) return true;
        } else if (pos === 'right') {
            if (stageX >= c.x && stageX <= c.x + c.w + 2) return true;
        } else {
            if (stageY >= c.y && stageY <= c.y + c.h + 2) return true;
        }

        // Use the wave peak to preserve hover across shorter neighboring icons.
        const mz = this._magZone;
        if (!mz?.visible) return false;
        if (this._previews.isOpen) {
            return stageX >= mz.x && stageX <= mz.x + mz.width &&
                stageY >= mz.y && stageY <= mz.y + mz.height;
        }
        const waveEdge = this._engine.getLiveWaveOuterEdge();
        if (!Number.isFinite(waveEdge)) return false;
        if (pos === 'left')
            return stageX >= c.x - 2 && stageX <= Math.max(c.x + c.w, waveEdge) + 6;
        if (pos === 'right')
            return stageX >= Math.min(c.x, waveEdge) - 6 && stageX <= c.x + c.w + 2;
        return stageY >= Math.min(c.y, waveEdge) - 6 && stageY <= c.y + c.h + 2;
    }

    _isPointInDockZones(px, py) {
        const hz = this._hitZone;
        const mz = this._magZone;
        const pos = this._geom?.position || 'bottom';
        // Include the outermost two pixels on fractional displays.
        const xLo = pos === 'left' ? -2 : 0;
        const xHi = pos === 'right' ? 2 : 0;
        const yHi = pos === 'bottom' ? 2 : 0;
        const inHit = Boolean(hz?.visible) &&
            px >= hz.x + xLo && px <= hz.x + hz.width + xHi &&
            py >= hz.y && py <= hz.y + hz.height + yHi;
        const inMag = Boolean(mz?.visible) &&
            px >= mz.x && px <= mz.x + mz.width &&
            py >= mz.y && py <= mz.y + mz.height;
        return (inHit || inMag) && this._isPointInLiveDock(px, py);
    }

    _verifyPointerOrLeave() {
        if (this._disposed || this._engine?.isFrozen) return false;
        if (this._lastPointerAlong === null && !this._engine?.hasActivePointer)
            return false;
        // External modal grabs can swallow the leave event.
        if ((Main.modalCount ?? 0) > 0 && !hasActiveAquaModal() && !Main.overview?.visible) {
            this._handlePointerLeave();
            return false;
        }
        try {
            const [px, py] = global.get_pointer();
            if (!this._isPointInDockZones(px, py)) {
                this._handlePointerLeave();
                return false;
            }
            return true;
        } catch {
            this._handlePointerLeave();
            return false;
        }
    }

    _reconcilePointerAfterMenu(useGrace = true) {
        if (!this._geom || !this._hitZone) return;
        this._timers.cancel('menu-grace');
        const check = () => {
            if (this._disposed || this._menu.isOpen || this._isStackOpen?.() || this._engine.isFrozen)
                return;
            try {
                const [px, py] = global.get_pointer();
                if (!this._isPointInDockZones(px, py)) {
                    this._handlePointerLeave();
                } else {
                    this._handlePointerMove(px, py);
                    // Refresh the tooltip target before the next frame.
                    this._updateHoveredFromPointer(this._pointerAlong(px, py));
                }
            } catch {
                this._handlePointerLeave();
            }
        };

        try {
            const [px, py] = global.get_pointer();
            if (this._isPointInDockZones(px, py)) {
                check();
                return;
            }
        } catch {}

        if (useGrace) {
            // Brief grace avoids jarring collapse right after selecting a menu item just above the dock
            this._timers.addOnce(160, check, 'menu-grace');
        } else {
            check();
        }
    }

    /**
     * Re-engage hover & magnification when the dock reveals or a modal/overlay closes
     * underneath a stationary cursor resting on the dock or display bottom edge.
     */
    reconcilePointer() {
        if (this._disposed) return;
        this._timers.addIdle(() => {
            if (this._disposed || this._autohide?.isHidden || this._engine?.isFrozen ||
                this._drag?.isDragging || this._isStackOpen?.())
                return;
            if ((Main.modalCount ?? 0) > 0 && !hasActiveAquaModal() && !Main.overview?.visible)
                return;
            try {
                const [px, py] = global.get_pointer();
                if (this._isPointInDockZones(px, py)) {
                    this._autohide.setHovered(true);
                    this._handlePointerMove(px, py);
                }
            } catch {}
        }, undefined, 'reveal-hover');
    }

    _handlePointerMove(stageX, stageY) {
        if (!this._geom || this._engine.isFrozen || this._drag.isDragging || this._isStackOpen?.()) return;
        const along = this._pointerAlong(stageX, stageY);
        const prevAlong = this._lastPointerAlong;
        const prevX = this._lastStageX;
        const prevY = this._lastStageY;
        const dx = Number.isFinite(prevX) ? stageX - prevX : 0;
        const dy = Number.isFinite(prevY) ? stageY - prevY : 0;
        const alongDelta = prevAlong !== null ? Math.abs(along - prevAlong) : 0;

        // Preserve the anchor while moving diagonally into the preview.
        const crossDelta = this._geom.vert
            ? dx * this._geom.inwardSign
            : dy * this._geom.inwardSign;
        const headingToPreview = this._previews.isOpen && !this._previews.pointerInside &&
            crossDelta > 0 && (this._geom.vert
                ? (crossDelta >= alongDelta * 0.45 && alongDelta < 28)
                : (crossDelta > alongDelta && alongDelta < 18));
        if (headingToPreview) {
            this._lastStageX = stageX;
            this._lastStageY = stageY;
            return;
        }

        if (!this._isPointInLiveDock(stageX, stageY)) {
            if (prevAlong !== null || this._engine.hasActivePointer)
                this._handlePointerLeave();
            return;
        }

        this._autohide.setHovered(true);
        this._timers.cancel('menu-grace');
        const anyMoved = !Number.isFinite(prevX) || dx * dx + dy * dy >= 0.25;
        this._lastStageX = stageX;
        this._lastStageY = stageY;

        const alongMoved = prevAlong === null || alongDelta >= 1.5;
        this._lastPointerAlong = along;
        this._engine.setPointer(along);

        if (alongMoved) {
            this._previews.cancelPending();
            if (this._previews.isOpen && !this._previews.pointerInside) {
                this._previewSnapRect = null;
                this._previews.scheduleHide(180, false);
            }
        } else if (anyMoved && !this._previews.isOpen) {
            this._previews.cancelPending();
        }
        // A running timeline already updates hover once per frame.
        if (!this._engine.isRunning) {
            this._needPreviewRearm = false;
            this._updateHoveredFromPointer(along);
            if (anyMoved && !this._previews.isOpen) this._schedulePreviewIfReady();
        } else if (anyMoved && !this._previews.isOpen) {
            this._needPreviewRearm = true;
        }
    }

    _updateHoveredFromPointer(along) {
        if (this._drag.isDragging || this._pressedItem) return;
        const idx = this._engine.pickChip(along);
        if (idx === this._hoveredIndex) return;
        this._hoveredIndex = idx;
        this._leavingTooltipIdx = -1;
        this._previewSnapRect = null;

        const actor = this._items[idx];
        if (!(actor instanceof DockItem)) {
            this._tooltip.hide(false);
            this._previews.scheduleHide();
            return;
        }

        const isFolderStack = actor.entry.kind === 'downloads' || actor.entry.kind === 'folder';
        if (isFolderStack && this._isStackHolding?.()) {
            this._tooltip.hide(true);
            this._previews.scheduleHide();
            return;
        }

        const rect = this._engine.getChipVisualRect(idx);
        if (rect && !this._menu.isOpen) {
            this._tooltip.show(actor.entry.key, actor.entry.name, rect, this._geom);
            if (actor.entry.kind === 'app' && actor.entry.running && !this._isStackOpen?.() && !this._pressedItem)
                this._schedulePreviewIfReady();
            else
                this._previews.scheduleHide();
        }
    }

    _handlePointerLeave() {
        if (this._disposed || this._engine?.isFrozen || !this._container?.get_stage?.()) return;
        this._timers.cancel('menu-grace');
        this._clearPressed();
        this._scrollAccum = 0;
        this._lastPointerAlong = null;
        this._lastStageX = NaN;
        this._lastStageY = NaN;
        this._previewSnapRect = null;
        this._needPreviewRearm = false;
        const prevIdx = this._hoveredIndex;
        this._hoveredIndex = -1;
        const inFs = monitorInFullscreen(this._monitorIndex);
        this._leavingTooltipIdx = inFs ? -1 : prevIdx;
        this._tooltip.hide(inFs, inFs);
        this._previews.scheduleHide();
        this._engine.setPointer(null);
        this._autohide.setHovered(false);
    }

    _clearPressed() {
        this._timers.cancel('long-press');
        if (this._pressedItem) {
            this._pressedItem.setPressed?.(false);
            this._pressedItem = null;
        }
        this._pressedIndex = -1;
    }

    _syncHoverAnchors() {
        if (this._drag.isDragging) {
            this._tooltip.hide(true);
            return;
        }
        if (this._menuGliding && this._menu.isOpen && this._menuTargetIdx >= 0) {
            const rect = this._engine.getChipVisualRect(this._menuTargetIdx);
            if (rect) this._menu.repositionAnchor(rect);
            return;
        }
        // Preserve the preview grace period when the pointer leaves the dock for a card.
        if (this._engine.isMotionActive && this._hoveredIndex >= 0) {
            this._previews.cancelPending();
            if (this._previews.isOpen && !this._previews.pointerInside) {
                this._previewSnapRect = null;
                this._previews.scheduleHide(180, false);
            }
        }
        if (this._lastPointerAlong !== null && !this._drag.isDragging && !this._engine.isFrozen) {
            // A shrinking pill can move away from a stationary pointer.
            if (!this._previews.isOpen && Number.isFinite(this._lastStageX) &&
                Number.isFinite(this._lastStageY) &&
                !this._isPointInLiveDock(this._lastStageX, this._lastStageY)) {
                this._handlePointerLeave();
                return;
            }
            this._updateHoveredFromPointer(this._lastPointerAlong);
        }
        if (this._isStackOpen?.()) {
            this._tooltip.hide(true);
            return;
        }
        const idx = this._hoveredIndex >= 0 ? this._hoveredIndex : this._focusedIndex;
        if (idx < 0) {
            // Keep the fading label anchored during collapse.
            if (this._leavingTooltipIdx >= 0 && this._tooltip.isFading) {
                const rect = this._engine.getChipVisualRect(this._leavingTooltipIdx, true);
                if (rect) this._tooltip.reposition(rect, this._geom);
            } else {
                this._leavingTooltipIdx = -1;
            }
            return;
        }
        const rect = this._engine.getChipVisualRect(idx, true);
        if (rect) {
            this._tooltip.reposition(rect, this._geom);
            if (this._needPreviewRearm && !this._engine.isMotionActive && !this._previews.isOpen) {
                this._needPreviewRearm = false;
                this._schedulePreviewIfReady();
            }
            if (this._previews.isOpen && !this._previews.pointerInside && this._previewSnapRect) {
                const s = this._previewSnapRect;
                if (Math.abs(rect.x - s.x) > 0.5 || Math.abs(rect.y - s.y) > 0.5 || Math.abs(rect.w - s.w) > 0.5) {
                    this._previewSnapRect = null;
                    this._previews.scheduleHide(180, false);
                }
            }
        }
    }

    _openMenuFrozen(actor, idx, sx = NaN, sy = NaN, button = Clutter.BUTTON_SECONDARY, forceGlide = false) {
        const switching = (this._menu.isOpen && this._menuActiveItem && this._menuActiveItem !== actor) || forceGlide;
        this._engine.settleBouncesImmediate();
        if (!switching) this._engine.setFrozen(true);
        const anchorRect = this._engine.getChipVisualRect(idx);
        const pressInfo = Number.isFinite(sx) && Number.isFinite(sy)
            ? { timeUs: GLib.get_monotonic_time(), x: sx, y: sy, button }
            : null;
        this._menu.openFor(actor, idx, anchorRect, pressInfo, forceGlide);
    }

    _switchMenuAt(sx, sy, forceGlide = false) {
        if (!this._geom || !this._hitZone?.visible) return false;
        if (!this._isPointInDockZones(sx, sy)) return false;
        const idx = this._engine.pickChip(this._pointerAlong(sx, sy));
        const actor = this._items[idx];
        if (!(actor instanceof DockItem)) return false;
        this._openMenuFrozen(actor, idx, sx, sy, Clutter.BUTTON_SECONDARY, forceGlide);
        return true;
    }

    switchMenuFromStack(sx, sy) {
        return this._switchMenuAt(sx, sy, true);
    }

    _handleButtonPress(ev) {
        if (!this._geom) return Clutter.EVENT_PROPAGATE;
        if (this._drag.isDragging || this._isStackOpen?.()) return Clutter.EVENT_STOP;
        const btn = ev.get_button();
        const [sx, sy] = ev.get_coords();
        const idx = this._engine.pickChip(this._pointerAlong(sx, sy));
        const actor = this._items[idx];
        if (!(actor instanceof DockItem)) return Clutter.EVENT_PROPAGATE;

        if (btn === Clutter.BUTTON_SECONDARY) {
            this._clearPressed();
            this._openMenuFrozen(actor, idx, sx, sy, Clutter.BUTTON_SECONDARY);
            return Clutter.EVENT_STOP;
        }
        if (btn === Clutter.BUTTON_PRIMARY) {
            this._clearPressed();
            this._pressedIndex = idx;
            this._pressedItem = actor;
            actor.setPressed(true);
            if (actor.entry.kind === 'downloads' || actor.entry.kind === 'folder')
                this._tooltip.hide(true);
            this._previews.cancelPending();
            this._drag.onPress(actor, idx, sx, sy);
            this._timers.addOnce(LONG_PRESS_MENU_MS, () => {
                if (this._pressedItem === actor && !this._drag.isDragging) {
                    this._drag.cancel();
                    this._clearPressed();
                    this._openMenuFrozen(actor, idx, sx, sy, Clutter.BUTTON_PRIMARY);
                }
            }, 'long-press');
            return Clutter.EVENT_STOP;
        }
        if (btn === Clutter.BUTTON_MIDDLE) {
            this._activateItem(actor, idx, 2, ev.get_state());
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _handleButtonRelease(ev) {
        if (ev.get_button() !== Clutter.BUTTON_PRIMARY) return Clutter.EVENT_PROPAGATE;
        this._timers.cancel('long-press');
        const wasDragging = this._drag.isDragging;
        const pressed = this._pressedIndex;
        this._clearPressed();
        if (wasDragging) return Clutter.EVENT_STOP;
        const [sx, sy] = ev.get_coords();
        const along = this._pointerAlong(sx, sy);
        let idx = this._engine.pickChip(along);
        if (idx < 0 && pressed >= 0 && this._isPointInDockZones(sx, sy))
            idx = this._engine.pickChip(along, true, 160);
        if (idx >= 0 && idx === pressed) {
            const actor = this._items[idx];
            if (actor instanceof DockItem)
                this._activateItem(actor, idx, 1, ev.get_state());
        }
        return Clutter.EVENT_STOP;
    }

    _handleScroll(ev) {
        if (this._drag.isDragging) return Clutter.EVENT_STOP;
        const cfg = this._getConfig();
        if (cfg.scrollAction === 'nothing' || !this._geom) return Clutter.EVENT_PROPAGATE;

        const [sx, sy] = ev.get_coords();
        const idx = this._engine.pickChip(this._pointerAlong(sx, sy));
        const actor = this._items[idx];
        if (!(actor instanceof DockItem) || actor.entry.kind !== 'app')
            return Clutter.EVENT_PROPAGATE;

        const dir = ev.get_scroll_direction();
        let step = 0;
        if (dir === Clutter.ScrollDirection.UP) {
            step = -1;
        } else if (dir === Clutter.ScrollDirection.DOWN) {
            step = 1;
        } else if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [, dy] = ev.get_scroll_delta();
            if (this._scrollKey !== actor.entry.key || this._scrollAccum * dy <= 0)
                this._scrollAccum = 0;
            this._scrollKey = actor.entry.key;
            this._scrollAccum += dy;
            if (Math.abs(this._scrollAccum) < 0.75) return Clutter.EVENT_STOP;
            step = this._scrollAccum > 0 ? 1 : -1;
            this._scrollAccum = 0;
        } else {
            return Clutter.EVENT_PROPAGATE;
        }

        const wins = appWindowsForConfig(actor.entry.app, cfg, this._monitorIndex);
        if (wins.length === 0) return Clutter.EVENT_STOP;

        if (cfg.scrollAction === 'cycle') {
            this._cycleWindows(wins, step < 0);
        } else if (cfg.scrollAction === 'minimize-restore') {
            if (step < 0) {
                for (const w of wins) if (!w.minimized) w.minimize();
            } else {
                for (const w of wins) if (w.minimized) w.unminimize();
                Main.activateWindow(wins[0]);
            }
        }
        return Clutter.EVENT_STOP;
    }

    _activateItem(item, chipIndex, button, modifiers = 0, keyboard = false) {
        const cfg = this._getConfig();
        const entry = item.entry;

        if (entry.kind === 'apps') {
            const shift = Boolean(modifiers & Clutter.ModifierType.SHIFT_MASK);
            const wantOverview = (cfg.appsButtonAction === 'overview') !== shift;
            if (wantOverview) {
                this._tooltip.hide(true);
                if (Main.overview?.visible) hideOverviewSafe();
                else Main.overview?.showApps?.();
            } else {
                if (Main.overview?.visible) return;
                this._onToggleLauncher?.(this._monitorIndex);
            }
            return;
        }

        if (entry.kind === 'downloads' || entry.kind === 'folder') {
            this._tooltip.hide(true);
            const folder = entry.kind === 'downloads'
                ? downloadsDir()
                : Gio.File.new_for_uri(entry.uri);
            const rect = this.getStackAnchorRect(item) ?? this._engine.getChipVisualRect(chipIndex);
            this._onOpenFolderStack?.({
                controller: this,
                item,
                rect,
                folder,
                title: entry.name,
                gicon: entry.gicon,
            });
            return;
        }

        if (entry.kind === 'trash' || entry.kind === 'mount' || entry.kind === 'location') {
            this._engine.startBounce(entry.key, 'once');
            launchUri(entry.kind === 'trash' ? 'trash:///' : entry.uri);
            return;
        }

        if (entry.kind !== 'app' || !entry.app) return;

        const action = button === 2 ? cfg.middleClickAction : cfg.leftClickAction;
        if (action === 'nothing') return;

        const app = entry.app;
        const wins = appWindowsForConfig(app, cfg, this._monitorIndex);

        if (action === 'new-window') {
            if (wins.length === 0) this._launchApp(app, entry.key);
            else if (app.can_open_new_window?.()) {
                try { app.open_new_window(-1); } catch (e) { logError(e, 'open_new_window'); }
            }
            return;
        }

        if (action === 'preview' && wins.length > 0) {
            this._previews.showNow(app, () => this._getPreviewAnchor(entry.key), keyboard);
            return;
        }

        if (wins.length === 0) {
            this._launchApp(app, entry.key);
            return;
        }

        if (action === 'minimize') {
            const unmin = wins.filter(w => !w.minimized);
            if (unmin.length > 0) {
                for (const w of unmin) w.minimize();
            } else {
                for (const w of wins) w.unminimize();
                Main.activateWindow(wins[0]);
            }
            return;
        }

        if (action === 'cycle') {
            this._cycleWindows(wins, false);
            return;
        }

        const activeWs = global.workspace_manager?.get_active_workspace?.() ?? null;
        const onWs = wins.filter(w => !activeWs || w.is_on_all_workspaces() || w.get_workspace() === activeWs);
        const visibleOnWs = onWs.filter(w => !w.minimized);
        const focused = getFocusedAppSafe() === app;

        if (visibleOnWs.length === 0) {
            const target = (onWs[0] ?? wins[0]);
            if (target.minimized) target.unminimize();
            Main.activateWindow(target);
        } else if (focused && visibleOnWs.length > 1) {
            this._cycleWindows(visibleOnWs, false);
        } else if (focused && cfg.clickToMinimize) {
            for (const w of visibleOnWs) w.minimize();
        } else {
            const top = visibleOnWs.reduce((a, b) => (b.get_user_time() > a.get_user_time() ? b : a));
            Main.activateWindow(top);
        }
    }

    _launchApp(app, key) {
        const now = GLib.get_monotonic_time();
        const id = app.get_id();
        if (this._lastLaunchId === id && (now - this._lastLaunchUs) < LAUNCH_LOCK_US) return;
        this._lastLaunchId = id;
        this._lastLaunchUs = now;

        this._engine.startBounce(key, 'launch');
        try {
            if (app.state === Shell.AppState.RUNNING && app.can_open_new_window?.())
                app.open_new_window(-1);
            else
                app.activate();
            hideOverviewSafe();
        } catch (e) {
            logError(e, `launchApp ${id}`);
        }
    }

    _cycleWindows(wins, backwards) {
        if (!wins.length) return;
        const focusedIdx = wins.findIndex(w => w.has_focus?.());
        const nextIdx = focusedIdx < 0
            ? 0
            : (focusedIdx + (backwards ? -1 : 1) + wins.length) % wins.length;
        const target = wins[nextIdx];
        if (target.minimized) target.unminimize();
        Main.activateWindow(target);
    }

    // Keyboard navigation
    focusDock() {
        this._autohide.revealNow();
        const firstIdx = this._items.findIndex(it => it instanceof DockItem);
        if (firstIdx < 0) return;
        this._setFocusedIndex(firstIdx);
        this._attachFocusCapture();
    }

    _exitFocus() {
        this._detachFocusCapture();
        if (this._focusedIndex >= 0) {
            this._items[this._focusedIndex]?.setKeyboardFocused?.(false);
            this._focusedIndex = -1;
        }
        this._engine.holdIndex(-1);
        this._tooltip.hide(true);
        this._autohide.evaluate(false);
    }

    _setFocusedIndex(idx) {
        this._lastPointerAlong = null;
        this._hoveredIndex = -1;
        this._previews.cancelPending();
        if (this._focusedIndex >= 0 && this._focusedIndex !== idx)
            this._items[this._focusedIndex]?.setKeyboardFocused?.(false);
        this._focusedIndex = idx;
        const item = this._items[idx];
        if (item instanceof DockItem) {
            item.setKeyboardFocused(true);
            item.grab_key_focus();
            this._engine.holdIndex(idx);
            const rect = this._engine.getChipVisualRect(idx);
            if (rect) this._tooltip.show(item.entry.key, item.entry.name, rect, this._geom);
        }
    }

    _moveFocus(delta) {
        const n = this._items.length;
        let index = this._focusedIndex;
        for (let i = 0; i < n; i++) {
            index = (index + delta + n) % n;
            if (this._items[index] instanceof DockItem) {
                this._setFocusedIndex(index);
                return;
            }
        }
    }

    _attachFocusCapture() {
        if (this._focusStageCaptureId) return;
        this._focusStageCaptureId = global.stage.connect('captured-event', (_s, ev) => {
            if (this._menu.isOpen || this._previews.isOpen) return Clutter.EVENT_PROPAGATE;
            const type = ev.type();
            if (type === Clutter.EventType.BUTTON_PRESS) {
                const target = eventTargetActor(ev);
                if (!target || (target !== this._hitZone && target !== this._magZone && !this._container.contains(target)))
                    this._exitFocus();
                return Clutter.EVENT_PROPAGATE;
            }
            if (type !== Clutter.EventType.KEY_PRESS) return Clutter.EVENT_PROPAGATE;

            const sym = ev.get_key_symbol();
            const vert = this._geom?.vert;
            if (sym === Clutter.KEY_Escape) {
                this._exitFocus();
                return Clutter.EVENT_STOP;
            }
            if ((!vert && sym === Clutter.KEY_Left) || (vert && sym === Clutter.KEY_Up)) {
                this._moveFocus(-1);
                return Clutter.EVENT_STOP;
            }
            if ((!vert && sym === Clutter.KEY_Right) || (vert && sym === Clutter.KEY_Down)) {
                this._moveFocus(1);
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter || sym === Clutter.KEY_space) {
                const idx = this._focusedIndex;
                const item = this._items[idx];
                this._exitFocus();
                if (item instanceof DockItem) this._activateItem(item, idx, 1, ev.get_state(), true);
                return Clutter.EVENT_STOP;
            }
            const menuKey = sym === Clutter.KEY_Menu ||
                (sym === Clutter.KEY_F10 && Boolean(ev.get_state() & Clutter.ModifierType.SHIFT_MASK));
            if (menuKey && this._focusedIndex >= 0) {
                const item = this._items[this._focusedIndex];
                if (item instanceof DockItem) this._openMenuFrozen(item, this._focusedIndex);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _detachFocusCapture() {
        if (this._focusStageCaptureId) {
            try { global.stage.disconnect(this._focusStageCaptureId); } catch {}
            this._focusStageCaptureId = 0;
        }
    }

    // Window minimize targets
    _updateAllGenieGeometry() {
        const cfg = this._getConfig();
        if (!cfg.enableGenieEffect || !this._geom) return;

        for (let i = 0; i < this._geom.chips.length; i++) {
            const chip = this._geom.chips[i];
            const entry = this._entries[i];
            if (entry?.kind !== 'app' || !entry.app) continue;
            const wins = appWindowsForConfig(entry.app, cfg, this._monitorIndex);
            if (wins.length === 0) continue;
            const rect = this._getGenieRect(chip);
            if (!rect) continue;
            for (const w of wins) {
                try { w.set_icon_geometry(rect); } catch {}
            }
        }
    }

    _syncWindowGenieGeometry(win) {
        const cfg = this._getConfig();
        if (!cfg.enableGenieEffect || !this._geom || !win) return;
        try {
            if (cfg.multiMonitor && win.get_monitor() !== this._monitorIndex) return;
            const app = Shell.WindowTracker.get_default()?.get_window_app(win);
            const id = app?.get_id?.();
            if (!id) return;
            const idx = this._entries.findIndex(e => e.appId === id);
            if (idx < 0) return;
            const rect = this._getGenieRect(this._geom.chips[idx]);
            if (rect) win.set_icon_geometry(rect);
        } catch {}
    }

    _getGenieRect(chip) {
        const r = restingIconStageRect(this._geom, chip);
        if (!r) return null;
        let rect = this._genieRects.get(chip.key);
        if (!rect) {
            rect = new Mtk.Rectangle({ x: r.x, y: r.y, width: r.w, height: r.h });
            this._genieRects.set(chip.key, rect);
        } else if (rect.x !== r.x || rect.y !== r.y || rect.width !== r.w || rect.height !== r.h) {
            rect.x = r.x;
            rect.y = r.y;
            rect.width = r.w;
            rect.height = r.h;
        }
        return rect;
    }

    // Reserve Overview space for the dock while the stock dash is hidden.
    _overviewDashReserveHeight() {
        if (!this._geom || this._geom.vert) return 0;
        const cfg = this._getConfig();
        const monH = this._geom.monitor?.height ?? 1080;
        const maxAllowed = Math.round(monH * 0.15); // GNOME Shell DASH_MAX_HEIGHT_RATIO
        const magExtra = Math.round(this._geom.iconSize * Math.max(0, (cfg.zoomMax ?? 1) - 1) * 0.65);
        const desired = Math.ceil(this._geom.dockH + this._geom.edgeMargin + Math.max(36, magExtra));
        return Math.min(maxAllowed, desired);
    }

    _syncOverviewDashClearance() {
        const dash = this._hiddenDash;
        if (!dash) return;
        const h = this._overviewDashReserveHeight();
        try {
            if (h > 0 && !dash.visible) dash.show();
            if (dash.opacity !== 0) dash.opacity = 0;
            if (dash.reactive) dash.reactive = false;
            if (h !== this._lastDashReserveH) {
                this._lastDashReserveH = h;
                dash.set_style(h > 0 ? `min-height: ${h}px; max-height: ${h}px;` : 'height: 0px;');
            }
            if (dash.height !== h) dash.set_height(h);
        } catch {}
    }

    _hideStockDash() {
        const dash = overviewDash();
        if (!dash) return;
        this._hiddenDash = dash;
        this._dashSaved = {
            opacity: dash.opacity,
            reactive: dash.reactive,
            visible: dash.visible,
        };
        const enforce = () => this._syncOverviewDashClearance();
        dash.add_style_class_name('aqua-dash-hidden');
        enforce();
        this._dashSignals.connect(dash, 'notify::opacity', enforce);
        this._dashSignals.connect(dash, 'notify::reactive', enforce);
        this._dashSignals.connect(dash, 'notify::visible', enforce);
    }

    _restoreStockDash() {
        this._dashSignals.disconnectAll();
        const dash = this._hiddenDash;
        this._hiddenDash = null;
        if (!dash) return;
        try {
            dash.remove_style_class_name('aqua-dash-hidden');
            dash.set_style(null);
            // Restore natural height. A cached allocation may be zero.
            dash.set_height(-1);
            dash.opacity = this._dashSaved?.opacity ?? 255;
            dash.reactive = this._dashSaved?.reactive ?? true;
            if (this._dashSaved?.visible !== undefined)
                dash.visible = this._dashSaved.visible;
        } catch {}
        this._dashSaved = null;
    }

    destroy() {
        this._disposed = true;
        this._exitFocus();
        this._timers.removeAll();
        this._signals.disconnectAll();
        this._restoreStockDash();

        this._drag?.destroy();
        this._menu?.destroy();
        this._previews?.destroy();
        this._tooltip?.destroy();
        this._autohide?.destroy();
        this._engine?.destroy();

        // Parent disposal alone does not run the JS destroy override that
        // cancels the per-item folder reader.
        this._container.remove_all_transitions();
        this._pillHost.remove_all_transitions();
        for (const item of this._itemMap.values()) item.destroy();
        this._genieRects.clear();
        this._itemMap.clear();
        this._clearExiting();
        this._items = [];
        this._entries = [];

        clearGlassBlur(this._pill);
        for (const actor of [this._strut, this._magZone, this._hitZone, this._container, this._pillHost]) {
            if (!actor) continue;
            Main.layoutManager.removeChrome(actor);
            actor.destroy();
        }
        this._strut = this._magZone = this._hitZone = null;
        this._container = this._iconLayer = this._pillHost = this._pill = null;
    }
}
