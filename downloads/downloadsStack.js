// Fan, grid and list views share one modal, folder request and dock anchor.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    actorContainsPoint,
    closePopupMenu,
    eventTargetActor,
    openPopupMenu,
} from '../compat/shell.js';
import {
    bindGlassStyle,
    buildSurfaceStyle,
    clearGlassBlur,
    setGlassBlur,
    styleAquaMenuItems,
    styleMenuSurface,
    surfaceBlurFlags,
} from '../core/blur.js';
import { _, format, ngettext } from '../core/i18n.js';
import {
    ModalSession,
    TimeoutGroup,
    animationsEnabled,
    clamp,
    launchUri,
    logError,
    syncMotionStyle,
} from '../core/utils.js';
import { computeFanArc, stackOrientation } from '../math/layout.js';
import {
    downloadsUri,
    enumerateRecent,
    getCachedThemedIcon,
    iconForFileInfo,
    invalidateFolderCache,
    thumbnailUriForFileInfo,
    trashFileAsync,
} from '../services/fileService.js';
import { createIcon } from '../ui/icons.js';
import { copyFileToClipboard } from './fileClipboard.js';

const FAN_CLEARANCE = 16;
const PANEL_CLEARANCE = 14;
const GRID_MAX_ITEMS = 48;

// Shorten captions in the middle to preserve file extensions.
function formatGridLabel(name, maxChars = 26) {
    if (!name || name.length <= maxChars) return name || '';
    const dot = name.lastIndexOf('.');
    const hasExt = dot > 1 && dot >= name.length - 7 && dot < name.length - 1;
    if (hasExt) {
        const ext = name.slice(dot);
        const tailLen = Math.min(ext.length + 4, Math.floor(maxChars * 0.42));
        const headLen = Math.max(6, maxChars - tailLen - 1);
        return `${name.slice(0, headLen).trimEnd()}…${name.slice(name.length - tailLen)}`;
    }
    const head = Math.ceil((maxChars - 1) * 0.62);
    const tail = Math.max(4, maxChars - 1 - head);
    return `${name.slice(0, head).trimEnd()}…${name.slice(name.length - tail)}`;
}

function formatFileSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function buildFileThumb(info, gicon, size, styleClass = '') {
    const uri = thumbnailUriForFileInfo(info);
    if (uri) {
        const photoSz = Math.max(18, Math.round(size * 0.78));
        const radius = Math.max(4, Math.round(photoSz * 0.16));
        const frame = new St.Widget({
            style_class: 'aqua-stack-photo-thumb',
            width: photoSz,
            height: photoSz,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        frame.set_style(
            `background-image: url("${uri}"); ` +
            `background-size: cover; border-radius: ${radius}px;`
        );
        return new St.Bin({
            style_class: `aqua-stack-photo-wrap ${styleClass}`.trim(),
            width: size,
            height: size,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: frame,
        });
    }

    return new St.Bin({
        style_class: `aqua-stack-icon-thumb ${styleClass}`.trim(),
        width: size,
        height: size,
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
        child: createIcon({
            gicon: gicon ?? iconForFileInfo(info),
            icon_size: size,
        }),
    });
}

export class DownloadsStackController {
    constructor({ getConfig, onVisibilityChange = null, onSwitchDockMenu = null }) {
        this._getConfig = getConfig;
        this._onVisibilityChange = onVisibilityChange;
        this._onSwitchDockMenu = onSwitchDockMenu;
        this._timers = new TimeoutGroup();
        this._modal = new ModalSession(this._timers, 'DownloadsStack');

        this._actor = null;
        this._fanMeta = this._panelMeta = null;
        this._fanPills = [];
        this._outgoing = null;
        this._presented = null;
        this._keyboardSelection = false;
        this._fileMenu = null;
        this._fileMenuAnchor = null;
        this._cancellable = null;
        this._captureId = 0;
        this._swallowBtnInStack = 0;
        this._overviewSigId = 0;
        this._flyers = new Set();
        this._arrivalQuery = null;
        this._lifetime = new Gio.Cancellable();
        this._destroyed = false;

        this._gen = 0;
        this._open = false;
        this._activeHost = null;
        this._anchorItem = null;
        this._rootFolder = null;
        this._rootIcon = null;
        this._anchorRect = null;
        this._dirStack = [];
        this._viewOverride = null;
        this._selectables = [];
        this._selectedIndex = -1;
        this._gridCols = 1;

        if (Main.overview) {
            this._overviewSigId = Main.overview.connect('showing', () => {
                if (this._open) this.close(true);
            });
        }
    }

    get isOpen() { return this._open; }
    get isOpenOrClosing() { return Boolean(this._activeHost); }
    get monitorIndex() { return this._activeHost?.monitorIndex ?? -1; }

    applySettings(cfg, change = null) {
        if (!cfg) return;
        const keys = change?.keys ?? new Set();
        if (keys.has('reduce-motion')) {
            if (this._actor) syncMotionStyle(this._actor);
            if (!animationsEnabled()) this._settleMotion();
        }
        if (!this._open) {
            if (this._activeHost) this._finishClose();
            return;
        }
        if (keys.has('downloads-view')) this._viewOverride = null;
        if (keys.has('downloads-view') || keys.has('downloads-max-files') || keys.has('downloads-sort')) {
            this._loadCurrentFolder();
            return;
        }
        if (!this._actor) return;
        if (keys.has('downloads-blur-effect') || keys.has('blur-effect') ||
            keys.has('downloads-item-font-color') || keys.has('interface-text-scale') ||
            keys.has('high-contrast')) {
            this._loadCurrentFolder();
        } else if (this._isFan) {
            for (const pill of this._fanPills) this._styleSurface(pill, cfg, true);
        } else {
            this._styleSurface(this._actor, cfg, false);
        }
    }

    _styleSurface(actor, cfg, fan) {
        const blurOn = surfaceBlurFlags(cfg).stack;
        const radius = fan ? clamp(cfg.downloadsItemRadius ?? 14, 0, 28)
            : clamp(cfg.downloadsBorderRadius ?? 22, 0, 40);
        if (fan) actor.child.set_style(`border-radius: ${radius}px;`);
        bindGlassStyle(actor, (_blurred, mode) => buildSurfaceStyle(mode, {
            highContrast: cfg.highContrast,
            blurOn,
            color: fan ? cfg.downloadsItemColor : cfg.downloadsPillColor,
            opacity: fan ? cfg.downloadsItemOpacity : cfg.downloadsBgOpacity,
            radius,
            borderColor: fan ? cfg.downloadsItemBorderColor : cfg.downloadsBorderColor,
            borderWidth: fan ? cfg.downloadsItemBorderWidth : cfg.downloadsBorderWidth,
        }));
    }

    open({ controller, item, rect, folder, title, gicon }) {
        if (this._destroyed || !folder || !controller) return;
        const folderUri = folder.get_uri?.() ?? '';

        const same = controller === this._activeHost && this._anchorItem === item &&
            folderUri === this._rootFolder?.get_uri();
        if (this._open && same) {
            this.close();
            return;
        }

        // Reuse the mapped glass and reverse from the current transforms if the
        // same root is reopened before its dismissal completes.
        const resume = same && this._actor && this._dirStack.length === 1 &&
            this._presented?.dir === this._currentDir();
        this._modal.cancelSwallow(Main, true);
        if (resume) {
            this._timers.cancel('close-watchdog');
            Shell.util_set_hidden_from_pick(this._actor, false);
        } else {
            this.close(true);
            this._activeHost = controller;
            this._anchorItem = item;
            this._rootFolder = folder;
            this._rootIcon = gicon;
            this._dirStack = [{ folder, title: title || _('Downloads') }];
            this._viewOverride = null;
        }
        this._anchorRect = rect;
        this._open = true;
        this._modal.push(Main);
        this._attachStageCapture();
        this._onVisibilityChange?.(true, controller);
        if (resume) {
            this.syncWithHost(controller);
            this._animateOpen(true);
            this._actor.grab_key_focus();
        } else {
            this._loadCurrentFolder();
        }
    }

    syncWithHost(controller) {
        if (!this._open || controller !== this._activeHost) return;
        const rect = controller.getStackAnchorRect?.(this._anchorItem);
        if (!rect) return;
        this._anchorRect = rect;
        if (this._actor) this._positionAt(rect, this._getConfig(), this._getMonitor());
    }

    // Use the same anchor math when opening and tracking an animating dock.
    _positionAt(rect, cfg, mon) {
        const fan = this._fanMeta;
        const { panelW, panelH } = fan ?? this._panelMeta;
        const originX = rect.x + rect.w * 0.5;
        const originY = cfg.vertical ? rect.y + rect.h * 0.5 : rect.y;
        const cx = fan?.baseCx ?? panelW * 0.5;
        const cy = fan?.baseCy ?? (cfg.vertical ? panelH * 0.5 : panelH);
        const half = fan ? fan.thumbSize * 0.5 : panelW * 0.5;
        const gap = fan ? FAN_CLEARANCE : PANEL_CLEARANCE;
        let x = originX - cx;
        let y = originY - cy;
        if (cfg.position === 'left') x = rect.x + rect.w + gap - cx + half;
        else if (cfg.position === 'right') x = rect.x - gap - cx - half;
        else y -= gap + (fan ? half : 0);

        const px = clamp(Math.round(x), mon.x + 10, mon.x + mon.width - panelW - 10);
        const py = clamp(Math.round(y), mon.y + mon.topInset + 10, mon.y + mon.height - panelH - 10);
        if (this._actor.x !== px || this._actor.y !== py)
            this._actor.set_position(px, py);

        // An edge clamp can keep the panel stationary while its anchor moves.
        if (fan) {
            for (const row of this._selectables) {
                row._collapseTx = originX - px - row._centerX;
                row._collapseTy = originY - py - row._centerY;
            }
        } else {
            const pivotX = cfg.vertical ? (cfg.position === 'left' ? 0 : 1)
                : clamp((originX - px) / panelW, 0.1, 0.9);
            const pivotY = cfg.vertical ? clamp((originY - py) / panelH, 0.1, 0.9) : 1;
            this._actor.set_pivot_point(pivotX, pivotY);
        }
    }

    _attachStageCapture() {
        if (this._captureId) return;
        this._captureId = global.stage.connect('captured-event', (_stage, ev) => {
            if (!this._open) return Clutter.EVENT_PROPAGATE;
            const type = ev.type();
            if (type === Clutter.EventType.KEY_PRESS) {
                const sym = ev.get_key_symbol();
                if (sym === Clutter.KEY_Super_L || sym === Clutter.KEY_Super_R) {
                    this.close(false);
                    return Clutter.EVENT_PROPAGATE;
                }
                return this._handleKey(ev);
            }
            if (type === Clutter.EventType.BUTTON_RELEASE && this._swallowBtnInStack) {
                if (ev.get_button() === this._swallowBtnInStack) {
                    this._swallowBtnInStack = 0;
                    return Clutter.EVENT_STOP;
                }
            }
            if (type === Clutter.EventType.SCROLL) {
                if (this._fileMenu?.isOpen) return Clutter.EVENT_STOP;
                if (this._keyboardSelection) {
                    this._panelMeta?.scroll.vadjustment.remove_transition('value');
                    this._selectIndex(-1);
                }
            }
            if (type === Clutter.EventType.ENTER && this._fileMenu?.isOpen) {
                const fBox = this._fileMenu.box ?? this._fileMenu.actor;
                const src = eventTargetActor(ev);
                if (!(src && fBox?.contains(src)))
                    return Clutter.EVENT_STOP;
                return Clutter.EVENT_PROPAGATE;
            }
            if (type !== Clutter.EventType.BUTTON_PRESS)
                return Clutter.EVENT_PROPAGATE;
            const [sx, sy] = ev.get_coords();
            const src = eventTargetActor(ev);
            const fileMenuBox = this._fileMenu?.box ?? this._fileMenu?.actor;
            const inFileMenu = Boolean(this._fileMenu?.isOpen && (
                (src && fileMenuBox?.contains(src)) ||
                actorContainsPoint(fileMenuBox, sx, sy)
            ));
            const hitFanRow = this._isFan
                ? this._selectables.find(r => actorContainsPoint(r, sx, sy))
                : null;
            const inStack = Boolean(this._actor && (
                (src && this._actor.contains(src)) ||
                (!this._isFan && actorContainsPoint(this._actor, sx, sy)) ||
                Boolean(hitFanRow)
            ));

            // Dismiss only the file menu and consume the matching release.
            if (this._fileMenu?.isOpen) {
                if (inFileMenu) return Clutter.EVENT_PROPAGATE;
                this._closeFileMenu();
                this._swallowBtnInStack = ev.get_button();
                return Clutter.EVENT_STOP;
            }

            if (inStack) {
                if (hitFanRow && !(src && this._actor.contains(src))) {
                    const btn = ev.get_button();
                    if (btn === Clutter.BUTTON_PRIMARY) {
                        hitFanRow._activate?.();
                        return Clutter.EVENT_STOP;
                    }
                    if (btn === Clutter.BUTTON_SECONDARY && hitFanRow._openMenu) {
                        hitFanRow._openMenu();
                        return Clutter.EVENT_STOP;
                    }
                }
                return Clutter.EVENT_PROPAGATE;
            }

            if (ev.get_button() === Clutter.BUTTON_SECONDARY) {
                const prevHost = this._activeHost;
                this.close(false, true);
                if (this._onSwitchDockMenu?.(sx, sy, prevHost)) {
                    this._modal.cancelSwallow(Main, false);
                    this._modal.pop(Main);
                    return Clutter.EVENT_STOP;
                }
                this._modal.swallowRelease(Main, ev.get_button(), () => this._open);
                return Clutter.EVENT_STOP;
            }

            // Consume the paired release as well.
            this._dismissSwallowingRelease(ev.get_button());
            return Clutter.EVENT_STOP;
        });
    }

    _dismissSwallowingRelease(button) {
        this.close(false, true);
        this._modal.swallowRelease(Main, button, () => this._open);
    }

    _detachStageCapture() {
        if (this._captureId) {
            try { global.stage.disconnect(this._captureId); } catch {}
            this._captureId = 0;
        }
    }

    _currentDir() {
        return this._dirStack.at(-1);
    }

    _loadCurrentFolder() {
        const gen = ++this._gen;
        this._cancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;

        const cfg = this._getConfig();
        const cur = this._currentDir();
        const requestedView = this._viewOverride ?? cfg.downloadsView ?? 'fan';
        const fanRequested = requestedView === 'fan' && this._dirStack.length === 1;
        const limit = fanRequested
            ? clamp(cfg.downloadsMaxFiles ?? 10, 3, 11)
            : GRID_MAX_ITEMS;

        enumerateRecent(cur.folder, cancellable, cfg.downloadsSort ?? 'newest', limit)
            .then(listing => {
                if (gen !== this._gen || cancellable.is_cancelled() || !this._open) return;
                this._cancellable = null;
                if (listing.error) {
                    this._modal.cancelSwallow(Main, true);
                    this.close(true);
                    return;
                }
                const effectiveView = requestedView === 'auto'
                    ? (listing.total <= 9 && this._dirStack.length === 1 ? 'fan' : 'grid')
                    : (this._dirStack.length > 1 && requestedView === 'fan' ? 'grid' : requestedView);

                // Theme or motion settings may have changed while the folder was loading.
                const liveCfg = this._getConfig();
                const files = effectiveView === 'fan'
                    ? listing.files.slice(0, clamp(liveCfg.downloadsMaxFiles ?? 10, 3, 11))
                    : listing.files;
                this._present(cur, files, listing.total, effectiveView, liveCfg);
            })
            .catch(err => {
                logError(err, 'DownloadsStack._loadCurrentFolder');
                if (gen === this._gen) this.close(true);
            });
    }

    _present(cur, files, total, view, cfg) {
        const prev = this._presented;
        const depth = this._dirStack.length;
        const direction = prev ? Math.sign(depth - prev.depth) : 0;
        const switching = prev && (direction || prev.view !== view) && animationsEnabled();
        if (prev) {
            const item = this._selectables[this._selectedIndex];
            prev.dir.selection = this._keyboardSelection ? item?._filename : null;
            prev.dir.scroll = this._panelMeta?.scroll.vadjustment.value ?? 0;
            prev.dir.view = prev.view;
        }

        this._clearCurrentActor(switching, direction);
        this._presented = { dir: cur, view, depth };
        if (view === 'fan') this._buildFan(cur, files, total, cfg);
        else this._buildPanel(cur, files, total, view, cfg);

        const actor = this._actor;
        syncMotionStyle(actor);
        if (cur.selection) {
            const index = this._selectables.findIndex(row => row._filename === cur.selection);
            if (index >= 0) this._selectIndex(index, true, false);
        }
        if (this._panelMeta && (cur.scroll || this._selectedIndex >= 0)) {
            // Scroll extents are unknown until the new content has a real allocation.
            const scroll = this._panelMeta.scroll;
            const id = scroll.connect('notify::allocation', () => {
                scroll.disconnect(id);
                if (actor !== this._actor || !this._open) return;
                if (cur.view === view) scroll.vadjustment.value = cur.scroll ?? 0;
                this._revealSelection(false);
            });
        }
        if (!prev) this._animateOpen(false);
        else if (switching) {
            actor.opacity = 0;
            actor.translation_x = direction * 26;
            if (!direction) actor.set_scale(0.98, 0.98);
            actor.ease({
                translation_x: 0, scale_x: 1, scale_y: 1, opacity: 255,
                duration: 160, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }
        actor.grab_key_focus();
    }

    _discardOutgoing() {
        if (!this._outgoing) return;
        const { actor, pills } = this._outgoing;
        this._outgoing = null;
        for (const p of pills) clearGlassBlur(p);
        clearGlassBlur(actor);
        actor.destroy();
    }

    _clearCurrentActor(fade = false, direction = 0) {
        this._discardOutgoing();
        this._closeFileMenu();
        const actor = this._actor;
        if (actor) {
            actor.remove_all_transitions();
            this._outgoing = { actor, pills: this._fanPills };
            if (fade && actor.mapped) {
                Shell.util_set_hidden_from_pick(actor, true);
                actor.ease({
                    translation_x: -direction * 18, opacity: 0,
                    duration: 105, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => {
                        if (this._outgoing?.actor === actor) this._discardOutgoing();
                    },
                });
            } else {
                this._discardOutgoing();
            }
        }
        this._actor = null;
        this._fanPills = [];
        this._selectables = [];
        this._selectedIndex = -1;
        this._keyboardSelection = false;
        this._fanMeta = null;
        this._panelMeta = null;
        this._presented = null;
    }

    _getMonitor() {
        const mon = Main.layoutManager?.monitors?.[this._activeHost?.monitorIndex ?? 0]
            ?? Main.layoutManager?.primaryMonitor;
        if (!mon) return { x: 0, y: 0, width: 1920, height: 1080, topInset: 0 };
        let topInset = 0;
        try {
            if (mon === Main.layoutManager.primaryMonitor && Main.panel?.visible)
                topInset = Main.panel.height || 0;
        } catch {}
        return { x: mon.x, y: mon.y, width: mon.width, height: mon.height, topInset };
    }

    _buildFan(cur, files, totalFiles, cfg) {
        const mon = this._getMonitor();
        const dockContainer = this._activeHost?.pillHost ?? this._activeHost?.container;

        const a = this._anchorRect ?? { x: mon.x + mon.width * 0.5, y: mon.y + mon.height - 84, w: 58, h: 58 };
        const originX = a.x + a.w * 0.5;
        const originY = cfg.vertical ? (a.y + a.h * 0.5) : a.y;
        const { curveSign, thumbFirst } = stackOrientation(cfg.position, originX, mon);

        const thumbSize = clamp(Math.round(cfg.iconSize * 0.86), 44, 68);
        const textScale = cfg.interfaceTextScale ?? 1;
        const maxLabelW = Math.round(230 * textScale);
        const rowH = Math.max(thumbSize + 6, 48);
        const labelGap = 12;

        // Build item descriptors: newest files bottom-to-top + "Open in Files" at top of arc
        const entries = files.map(info => ({
            kind: 'file',
            info,
            file: cur.folder.get_child(info.get_name()),
            label: info.get_display_name(),
        }));
        const overflow = Math.max(0, totalFiles - files.length);
        entries.push({
            kind: 'open',
            info: null,
            file: cur.folder,
            label: overflow > 0
                ? format(ngettext('%d More in Files', '%d More in Files', overflow), overflow)
                : (files.length > 0 ? _('Open in Files') : format(_('%s is Empty'), cur.title)),
            gicon: this._rootIcon ?? getCachedThemedIcon('folder'),
        });

        const n = entries.length;
        const availH = cfg.vertical
            ? Math.max(220, mon.height - mon.topInset - FAN_CLEARANCE * 2 - 20)
            : Math.max(180, originY - (mon.y + mon.topInset) - FAN_CLEARANCE - 28);
        const stepY = n > 1
            ? clamp(Math.min(thumbSize + 6, (availH - rowH) / (n - 1)), 36, 56)
            : thumbSize + 8;
        // Authentic macOS sweep clamped cleanly inside screen bounds on the curving side
        const availCurveRoom = curveSign > 0
            ? Math.max(0, mon.x + mon.width - originX - thumbSize * 0.65 - 16)
            : Math.max(0, originX - mon.x - thumbSize * 0.65 - 16);
        const curveSpan = Math.min(availCurveRoom, clamp(Math.round(mon.width * 0.042), 54, 84));
        const arc = computeFanArc(n, stepY, curveSpan, curveSign);

        const fan = new St.Widget({
            name: 'aquaDownloadsFan',
            style_class: 'aqua-fan-canvas',
            reactive: false,
            can_focus: true,
            clip_to_allocation: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        if (cfg.highContrast) fan.add_style_class_name('aqua-high-contrast');

        const blurPills = surfaceBlurFlags(cfg).stack;
        const fontCss = textScale > 1.01 ? ` font-size: ${textScale.toFixed(2)}em;` : '';
        const fg = cfg.highContrast ? '#ffffff' : cfg.downloadsItemFontColor;

        const rows = [];
        this._fanPills = [];

        // Build tight per-item rows so every pill hugs its icon at an exact 12px gap
        for (let i = 0; i < n; i++) {
            const item = entries[i];
            const row = new St.BoxLayout({
                style_class: 'aqua-fan-row',
                orientation: Clutter.Orientation.HORIZONTAL,
                reactive: true,
                can_focus: true,
                track_hover: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            row.get_layout_manager().set_spacing(labelGap);

            const label = new St.Label({
                text: item.label,
                style_class: 'aqua-fan-label',
                y_align: Clutter.ActorAlign.CENTER,
            });
            label.clutter_text.set_line_wrap(false);
            label.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
            label.set_style(`color: ${fg};${fontCss} max-width: ${maxLabelW - 26}px;`);

            const pillFill = new St.Bin({
                style_class: 'aqua-fan-pill-fill',
                y_align: Clutter.ActorAlign.CENTER,
                child: label,
            });
            const labelPill = new St.Bin({
                style_class: 'aqua-fan-label-pill',
                y_align: Clutter.ActorAlign.CENTER,
                child: pillFill,
            });
            // Set the blur class before the fan is added to the stage.
            setGlassBlur(labelPill, blurPills, true);
            this._styleSurface(labelPill, cfg, true);
            this._fanPills.push(labelPill);

            const thumb = buildFileThumb(item.info, item.gicon, thumbSize, 'aqua-fan-thumb');
            thumb.rotation_angle_z = arc[i].tiltDeg;

            if (thumbFirst) {
                row.add_child(thumb);
                row.add_child(labelPill);
            } else {
                row.add_child(labelPill);
                row.add_child(thumb);
            }

            row._activate = () => {
                launchUri(item.file.get_uri());
                this.close(false);
            };
            row._openMenu = item.kind === 'file'
                ? () => this._openFileMenu(labelPill, item.file, cur.folder)
                : null;
            row._labelPill = labelPill;
            this._bindRow(row, thumb, item.label, item.info?.get_name(), i);
            fan.add_child(row);
            rows.push(row);
        }

        // Attach to Main.uiGroup first so St theme nodes are resolved for exact pill widths
        if (dockContainer && dockContainer.get_parent() === Main.uiGroup)
            Main.uiGroup.insert_child_below(fan, dockContainer);
        else
            Main.uiGroup.add_child(fan);

        // Measure exact per-row widths and align every icon's center onto the exact arc
        const pad = 16;
        const rowLayouts = new Array(n);
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;

        for (let i = 0; i < n; i++) {
            const pill = rows[i]._labelPill;
            const [, natPillW] = pill.get_preferred_width(-1);
            const pillW = Math.min(maxLabelW, Math.max(40, Math.ceil(natPillW)));
            const rowW = pillW + labelGap + thumbSize;
            const iconLocalCx = thumbFirst ? (thumbSize * 0.5) : (pillW + labelGap + thumbSize * 0.5);
            const rx = arc[i].x - iconLocalCx;
            const ry = arc[i].y - rowH * 0.5;
            rowLayouts[i] = { rx, ry, rowW, iconLocalCx };

            if (rx < minX) minX = rx;
            if (rx + rowW > maxX) maxX = rx + rowW;
            if (ry < minY) minY = ry;
            if (ry + rowH > maxY) maxY = ry + rowH;
        }

        const panelW = Math.ceil(maxX - minX + pad * 2);
        const panelH = Math.ceil(maxY - minY + pad * 2);
        const baseCx = arc[0].x - minX + pad;
        const baseCy = arc[0].y - minY + pad;

        fan.set_size(panelW, panelH);
        for (let i = 0; i < n; i++) {
            const row = rows[i];
            const lay = rowLayouts[i];
            const fx = Math.round(lay.rx - minX + pad);
            const fy = Math.round(lay.ry - minY + pad);
            row.set_position(fx, fy);
            row.set_size(lay.rowW, rowH);
            row.set_pivot_point(lay.iconLocalCx / Math.max(1, lay.rowW), 0.5);

            row._centerX = fx + lay.iconLocalCx;
            row._centerY = fy + rowH * 0.5;
        }

        this._actor = fan;
        this._selectables = rows;
        this._gridCols = 1;
        this._isFan = true;
        this._fanMeta = { panelW, panelH, baseCx, baseCy, thumbSize, thumbFirst };
        this._positionAt(a, cfg, mon);
    }

    _buildPanel(cur, files, totalFiles, view, cfg) {
        const mon = this._getMonitor();
        const dockContainer = this._activeHost?.pillHost ?? this._activeHost?.container;

        const isGrid = view === 'grid';
        const cols = isGrid ? clamp(Math.floor((mon.width - 80) / 122), 3, 4) : 1;
        const tileW = isGrid ? 112 : 352;
        const colGap = 10;
        const padH = 16;
        const panelW = isGrid
            ? Math.min(mon.width - 32, cols * tileW + (cols - 1) * colGap + padH * 2)
            : Math.min(mon.width - 32, 384);

        const panel = new St.BoxLayout({
            name: 'aquaDownloadsPanel',
            style_class: `aqua-dl-panel aqua-dl-${view}`,
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            can_focus: true,
            width: panelW,
        });
        if (cfg.highContrast) panel.add_style_class_name('aqua-high-contrast');

        const blurOn = surfaceBlurFlags(cfg).stack;
        setGlassBlur(panel, blurOn, true);

        this._styleSurface(panel, cfg, false);

        // Header: Back (when in subfolder) + title/count + segmented Fan/Grid/List switcher + Open
        panel.add_child(this._buildPanelHeader(cur, totalFiles, view, cfg));
        panel.add_child(new St.Widget({ style_class: 'aqua-dl-divider' }));

        const scroll = new St.ScrollView({
            style_class: 'aqua-dl-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
        });
        const content = new St.BoxLayout({
            style_class: isGrid ? 'aqua-dl-grid-body' : 'aqua-dl-list-body',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        content.get_layout_manager().set_spacing(isGrid ? 8 : 3);

        const textScale = cfg.interfaceTextScale ?? 1;
        const fontCss = textScale > 1.01 ? ` font-size: ${textScale.toFixed(2)}em;` : '';
        const fg = cfg.highContrast ? '#ffffff' : cfg.downloadsItemFontColor;
        const selectables = [];

        if (files.length === 0) {
            const empty = new St.Label({
                text: format(_('%s is Empty'), cur.title),
                style_class: 'aqua-dl-empty',
                x_align: Clutter.ActorAlign.CENTER,
            });
            empty.set_style(`color: ${fg};${fontCss}`);
            content.add_child(empty);
        } else if (isGrid) {
            for (let i = 0; i < files.length; i += cols) {
                const rowBox = new St.BoxLayout({
                    style_class: 'aqua-dl-grid-row',
                    orientation: Clutter.Orientation.HORIZONTAL,
                    x_expand: true,
                });
                rowBox.get_layout_manager().set_spacing(colGap);
                for (let j = i; j < Math.min(i + cols, files.length); j++) {
                    const tile = this._buildGridTile(files[j], cur.folder, tileW, fg, fontCss, textScale, selectables.length);
                    selectables.push(tile);
                    rowBox.add_child(tile);
                }
                content.add_child(rowBox);
            }
        } else {
            for (let i = 0; i < files.length; i++) {
                const row = this._buildListRow(files[i], cur.folder, fg, fontCss, i);
                selectables.push(row);
                content.add_child(row);
            }
        }

        scroll.set_child(content);
        panel.add_child(scroll);

        // Footer bar when overflowing
        if (totalFiles > files.length) {
            const moreBtn = new St.Button({
                label: format(ngettext('Show %d More in Files…', 'Show %d More in Files…', totalFiles - files.length),
                    totalFiles - files.length),
                style_class: 'aqua-dl-footer-btn',
                x_expand: true,
            });
            moreBtn.connect('clicked', () => {
                launchUri(cur.folder.get_uri());
                this.close(false);
            });
            panel.add_child(moreBtn);
        }

        const a = this._anchorRect ?? { x: mon.x + mon.width * 0.5, y: mon.y + mon.height - 84, w: 58, h: 58 };
        const originY = a.y;

        const maxPanelH = Math.min(
            Math.round(mon.height * 0.66),
            cfg.vertical ? (mon.height - mon.topInset - 32) : (originY - (mon.y + mon.topInset) - PANEL_CLEARANCE - 24)
        );
        this._actor = panel;
        this._selectables = selectables;
        this._gridCols = cols;
        this._isFan = false;
        if (dockContainer && dockContainer.get_parent() === Main.uiGroup)
            Main.uiGroup.insert_child_below(panel, dockContainer);
        else
            Main.uiGroup.add_child(panel);

        const [, natH] = panel.get_preferred_height(panelW);
        const panelH = Math.min(Math.ceil(natH), Math.max(180, maxPanelH));
        panel.height = panelH;
        this._panelMeta = { panelW, panelH, scroll };
        this._positionAt(a, cfg, mon);

    }

    _animateOpen(resume) {
        const actor = this._actor;
        if (!animationsEnabled() || !actor.mapped) {
            this._settleMotion();
            return;
        }
        if (!this._isFan) {
            if (!resume) {
                actor.set_scale(0.90, 0.90);
                actor.set(this._panelOffset());
                actor.opacity = 0;
            }
            actor.ease({
                scale_x: 1, scale_y: 1, translation_x: 0, translation_y: 0, opacity: 255,
                duration: Math.round(175 - actor.opacity * 0.36),
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
            return;
        }

        // Stagger by a bounded amount so long folders respond as fast as short ones.
        if (resume) actor.ease({ opacity: 255, translation_x: 0, scale_x: 1, scale_y: 1,
            duration: 90, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
        for (const [i, row] of this._selectables.entries()) {
            if (!resume) {
                row.translation_x = row._collapseTx;
                row.translation_y = row._collapseTy;
                row.set_scale(0.60, 0.60);
                row.opacity = row._labelPill.opacity = 0;
            }
            const delay = resume ? 0 : Math.round(44 * i / this._selectables.length);
            row.ease({
                translation_x: 0, translation_y: 0, scale_x: 1, scale_y: 1, opacity: 255,
                duration: resume ? 150 : 205, delay, mode: Clutter.AnimationMode.EASE_OUT_QUART,
            });
            row._labelPill.ease({
                opacity: 255, duration: 105, delay: resume ? 0 : delay + 35,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
    }

    _panelOffset() {
        const { position } = this._getConfig();
        return {
            translation_x: position === 'left' ? -10 : position === 'right' ? 10 : 0,
            translation_y: position === 'bottom' ? 10 : 0,
        };
    }

    _buildPanelHeader(cur, totalFiles, activeView, cfg) {
        const hdr = new St.BoxLayout({
            style_class: 'aqua-dl-header',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        hdr.get_layout_manager().set_spacing(8);

        if (this._dirStack.length > 1) {
            const backBtn = new St.Button({
                style_class: 'aqua-dl-icon-btn',
                y_align: Clutter.ActorAlign.CENTER,
                child: createIcon({ icon_name: 'go-previous-symbolic', icon_size: 14 }),
                accessible_name: _('Back'),
            });
            backBtn.connect('clicked', () => this._drillUp());
            hdr.add_child(backBtn);
        }

        const titleCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const titleLbl = new St.Label({
            text: cur.title,
            style_class: 'aqua-dl-hdr-title',
        });
        titleLbl.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        const textScale = cfg.interfaceTextScale ?? 1;
        if (textScale > 1.01) titleLbl.set_style(`font-size: ${(1.08 * textScale).toFixed(2)}em;`);
        const subLbl = new St.Label({
            text: format(ngettext('%d item', '%d items', totalFiles), totalFiles),
            style_class: 'aqua-dl-hdr-sub',
        });
        if (textScale > 1.01) subLbl.set_style(`font-size: ${(0.85 * textScale).toFixed(2)}em;`);
        titleCol.add_child(titleLbl);
        titleCol.add_child(subLbl);
        hdr.add_child(titleCol);

        // Unified macOS glass segmented view switcher (Fan | Grid | List)
        const seg = new St.BoxLayout({
            style_class: 'aqua-dl-segmented',
            orientation: Clutter.Orientation.HORIZONTAL,
            y_align: Clutter.ActorAlign.CENTER,
        });
        seg.get_layout_manager().set_spacing(2);
        for (const [mode, iconName, tip] of [
            ['fan', 'view-continuous-symbolic', _('Fan View')],
            ['grid', 'view-grid-symbolic', _('Grid View')],
            ['list', 'view-list-symbolic', _('List View')],
        ]) {
            if (mode === 'fan' && this._dirStack.length > 1) continue;
            const btn = new St.Button({
                style_class: activeView === mode
                    ? 'aqua-dl-seg-btn aqua-dl-seg-btn-active'
                    : 'aqua-dl-seg-btn',
                child: createIcon({ icon_name: iconName, icon_size: 14 }),
                accessible_name: tip,
            });
            btn.connect('clicked', () => {
                if (mode === activeView && !this._cancellable) return;
                this._viewOverride = mode;
                this._loadCurrentFolder();
            });
            seg.add_child(btn);
        }
        hdr.add_child(seg);

        const openBtn = new St.Button({
            label: _('Open'),
            style_class: 'aqua-dl-open-btn',
            y_align: Clutter.ActorAlign.CENTER,
        });
        openBtn.connect('clicked', () => {
            launchUri(cur.folder.get_uri());
            this.close(false);
        });
        hdr.add_child(openBtn);
        return hdr;
    }

    _buildGridTile(info, parentFolder, tileW, fg, fontCss, textScale, idx) {
        const name = info.get_display_name();

        const tile = new St.BoxLayout({
            style_class: 'aqua-dl-grid-tile',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            can_focus: true,
            track_hover: true,
            width: tileW,
            x_align: Clutter.ActorAlign.CENTER,
        });

        const thumb = buildFileThumb(info, null, 60, 'aqua-dl-grid-icon');

        // True 2-line centered wrapped caption (ClutterText ellipsize forces 1-line mode,
        // so we pre-truncate cleanly with extension preservation and clip cleanly to 2 lines)
        const twoLineH = Math.ceil(34 * textScale);
        const label = new St.Label({
            text: formatGridLabel(name, 22),
            style_class: 'aqua-dl-grid-label',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
            height: twoLineH,
            clip_to_allocation: true,
        });
        label.clutter_text.set_single_line_mode(false);
        label.clutter_text.set_line_wrap(true);
        label.clutter_text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        label.clutter_text.set_ellipsize(Pango.EllipsizeMode.NONE);
        label.clutter_text.set_line_alignment(Pango.Alignment.CENTER);
        label.set_style(`color: ${fg};${fontCss} width: ${tileW - 12}px;`);

        tile.add_child(thumb);
        tile.add_child(label);
        return this._bindFileItem(tile, thumb, info, parentFolder, name, idx);
    }

    _buildListRow(info, parentFolder, fg, fontCss, idx) {
        const isDir = info.get_file_type?.() === Gio.FileType.DIRECTORY;
        const name = info.get_display_name();

        const row = new St.BoxLayout({
            style_class: 'aqua-dl-list-row',
            orientation: Clutter.Orientation.HORIZONTAL,
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        row.get_layout_manager().set_spacing(10);

        const thumb = buildFileThumb(info, null, 26, 'aqua-dl-list-thumb');
        row.add_child(thumb);

        const label = new St.Label({
            text: name,
            style_class: 'aqua-dl-list-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.set_ellipsize(Pango.EllipsizeMode.MIDDLE);
        label.set_style(`color: ${fg};${fontCss}`);
        row.add_child(label);

        if (isDir) {
            row.add_child(createIcon({
                icon_name: 'go-next-symbolic',
                icon_size: 13,
                style_class: 'aqua-dl-list-chevron',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        } else {
            const bytes = info.get_size?.() ?? -1;
            const sizeText = formatFileSize(bytes);
            if (sizeText) {
                row.add_child(new St.Label({
                    text: sizeText,
                    style_class: 'aqua-dl-list-meta',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
        }
        return this._bindFileItem(row, thumb, info, parentFolder, name, idx);
    }

    _bindFileItem(row, thumb, info, parentFolder, name, idx) {
        const filename = info.get_name();
        const file = parentFolder.get_child(filename);
        row._activate = () => {
            if (!this._currentDir()?.folder.equal(parentFolder)) return;
            if (info.get_file_type() === Gio.FileType.DIRECTORY) {
                this._dirStack.push({ folder: file, title: name });
                this._loadCurrentFolder();
            } else {
                launchUri(file.get_uri());
                this.close(false);
            }
        };
        row._openMenu = () => this._openFileMenu(row, file, parentFolder);
        return this._bindRow(row, thumb, name, filename, idx);
    }

    _bindRow(row, thumb, label, filename, idx) {
        row._filename = filename;
        row.accessible_name = label;
        row._thumb = thumb;
        thumb.set_pivot_point(0.5, 0.5);
        row.connect('button-press-event', (_r, ev) => {
            const btn = ev.get_button();
            this._selectIndex(idx);
            if (btn === Clutter.BUTTON_PRIMARY) row._activate();
            else if (btn === Clutter.BUTTON_SECONDARY && row._openMenu) row._openMenu();
            else return Clutter.EVENT_PROPAGATE;
            return Clutter.EVENT_STOP;
        });
        // Motion, not synthetic crossing events during keyboard scrolling, takes
        // selection back from the keyboard.
        row.connect('motion-event', () => {
            if (!this._fileMenu?.isOpen) this._selectIndex(idx);
            return Clutter.EVENT_PROPAGATE;
        });
        row.connect('leave-event', () => {
            if (!this._keyboardSelection && !this._fileMenu?.isOpen && this._selectedIndex === idx)
                this._selectIndex(-1);
            return Clutter.EVENT_PROPAGATE;
        });
        return row;
    }

    _drillUp() {
        if (this._dirStack.length <= 1) return;
        this._dirStack.pop();
        this._loadCurrentFolder();
    }

    // File Item Right-Click Menu (Open, Copy URI list, Show in Files, Trash)
    _resolveFileMenuSource(anchor, side) {
        if (!this._isFan || !this._fanPills?.length) return anchor;
        const [ax, ay] = anchor.get_transformed_position();
        const [aw, ah] = anchor.get_transformed_size();
        let edgeX = side === St.Side.LEFT ? ax + aw : ax;
        for (const p of this._fanPills) {
            const [px] = p.get_transformed_position();
            const [pw] = p.get_transformed_size();
            if (pw <= 0) continue;
            if (side === St.Side.LEFT) edgeX = Math.max(edgeX, px + pw);
            else edgeX = Math.min(edgeX, px);
        }
        if (!this._fileMenuAnchor) {
            this._fileMenuAnchor = new St.Widget({
                name: 'aquaFileMenuAnchor',
                reactive: false,
                opacity: 0,
                visible: false,
            });
            Main.uiGroup.add_child(this._fileMenuAnchor);
        }
        const rx = Math.round(side === St.Side.LEFT ? edgeX - 1 : edgeX);
        const ry = Math.round(ay);
        const rh = Math.max(1, Math.round(ah));
        this._fileMenuAnchor.set_position(rx, ry);
        this._fileMenuAnchor.set_size(1, rh);
        this._fileMenuAnchor.show();
        try {
            this._fileMenuAnchor.allocate(new Clutter.ActorBox({
                x1: rx, y1: ry, x2: rx + 1, y2: ry + rh,
            }));
        } catch {}
        return this._fileMenuAnchor;
    }

    _openFileMenu(anchor, file, parentFolder) {
        this._closeFileMenu();
        const cfg = this._getConfig();
        const mon = this._getMonitor();
        const a = this._anchorRect;
        const onLeftHalf = Boolean(a && mon && (a.x + a.w * 0.5) < (mon.x + mon.width * 0.5));
        const openRight = cfg.position === 'left' ||
            (cfg.position !== 'right' && Boolean(this._fanMeta?.thumbFirst ?? onLeftHalf));
        const side = openRight ? St.Side.LEFT : St.Side.RIGHT;
        const source = this._resolveFileMenuSource(anchor, side);
        const menu = new PopupMenu.PopupMenu(source, 0.5, side);
        this._fileMenu = menu;
        menu.actor.add_style_class_name('aqua-menu');
        menu.actor.add_style_class_name(side === St.Side.LEFT ? 'aqua-menu-left' : 'aqua-menu-right');
        if (cfg.highContrast) menu.actor.add_style_class_name('aqua-high-contrast');
        styleMenuSurface(menu, cfg);

        menu.addAction(_('Open'), () => {
            launchUri(file.get_uri());
            this.close(false);
        });
        menu.addAction(_('Copy'), () => {
            try { copyFileToClipboard(file); }
            catch (e) { logError(e, 'copyFileToClipboard'); }
        });
        menu.addAction(_('Show in Files'), () => {
            launchUri(parentFolder.get_uri());
            this.close(false);
        });
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction(_('Move to Trash'), () => {
            const uri = parentFolder.get_uri();
            trashFileAsync(file, this._lifetime)
                .then(() => {
                    if (this._destroyed) return;
                    invalidateFolderCache(uri);
                    this._activeHost?.refreshFolderStacks(null, uri);
                    if (this._open && this._currentDir()?.folder.equal(parentFolder))
                        this._loadCurrentFolder();
                })
                .catch(e => {
                    if (!this._destroyed) logError(e, 'trashFileAsync');
                });
        });
        styleAquaMenuItems(menu);

        // Keep the folder open while its context menu owns input.
        Main.uiGroup.add_child(menu.actor);
        menu.connect('open-state-changed', (_m, open) => {
            if (!open) {
                this._timers.addIdle(() => {
                    if (this._fileMenu === menu) this._closeFileMenu();
                }, undefined, 'close-fmenu');
            }
        });
        openPopupMenu(menu, animationsEnabled());
    }

    _closeFileMenu() {
        if (!this._fileMenu) {
            this._fileMenuAnchor?.hide();
            return;
        }
        const m = this._fileMenu;
        this._fileMenu = null;
        try { closePopupMenu(m, false); } catch {}
        try { m.destroy(); } catch {}
        this._fileMenuAnchor?.hide();
    }

    // Keyboard Navigation
    _selectIndex(idx, fromKeyboard = false, animate = true) {
        this._keyboardSelection = fromKeyboard;
        if (idx === this._selectedIndex) return;
        this._setSelected(this._selectables[this._selectedIndex], false, animate);
        this._selectedIndex = idx;
        this._setSelected(this._selectables[idx], true, animate);
        if (fromKeyboard && animate) this._revealSelection(true);
    }

    _revealSelection(animate) {
        const selected = this._selectables[this._selectedIndex];
        if (!selected || !this._panelMeta) return;
        const adj = this._panelMeta.scroll.vadjustment;
        const row = this._gridCols === 1 ? selected : selected.get_parent();
        const { y1, y2 } = row.get_allocation_box();
        adj.remove_transition('value');
        const target = clamp(adj.value, y2 - adj.page_size, y1);
        if (target === adj.value) return;
        if (!animate || !animationsEnabled()) adj.value = target;
        else adj.ease(target, { duration: 125, mode: Clutter.AnimationMode.EASE_OUT_CUBIC });
    }

    _setSelected(row, active, animate) {
        if (!row) return;
        if (active) row.add_style_class_name('aqua-dl-selected');
        else row.remove_style_class_name('aqua-dl-selected');
        if (!this._isFan && this._gridCols === 1) return;
        row._thumb.ease({
            translation_y: active && animationsEnabled() ? -2 : 0,
            duration: animate && animationsEnabled() ? (active ? 95 : 130) : 0,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    _handleKey(ev) {
        const sym = ev.get_key_symbol();
        if (this._fileMenu?.isOpen) {
            if (sym !== Clutter.KEY_Escape) return Clutter.EVENT_PROPAGATE;
            this._closeFileMenu();
            this._actor?.grab_key_focus();
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Escape) { this.close(false); return Clutter.EVENT_STOP; }
        if (sym === Clutter.KEY_BackSpace && this._dirStack.length > 1) {
            this._drillUp();
            return Clutter.EVENT_STOP;
        }
        const n = this._selectables.length;
        if (n === 0) return Clutter.EVENT_PROPAGATE;

        const cur = this._selectedIndex;
        const cols = this._gridCols;
        if (sym === Clutter.KEY_Home || sym === Clutter.KEY_End) {
            this._selectIndex(sym === Clutter.KEY_Home ? 0 : n - 1, true);
            return Clutter.EVENT_STOP;
        }
        let step = 0;
        if (sym === Clutter.KEY_Up) step = this._isFan ? 1 : -cols;
        else if (sym === Clutter.KEY_Down) step = this._isFan ? -1 : cols;
        else if (cols > 1 && sym === Clutter.KEY_Left) step = -1;
        else if (cols > 1 && sym === Clutter.KEY_Right) step = 1;
        if (step) {
            const first = this._isFan && step < 0 ? n - 1 : 0;
            this._selectIndex(cur < 0 ? first : clamp(cur + step, 0, n - 1), true);
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter || sym === Clutter.KEY_space) {
            if (cur >= 0) this._selectables[cur]?._activate?.();
            return Clutter.EVENT_STOP;
        }
        const menuKey = sym === Clutter.KEY_Menu ||
            (sym === Clutter.KEY_F10 && Boolean(ev.get_state() & Clutter.ModifierType.SHIFT_MASK));
        if (menuKey && cur >= 0 && this._selectables[cur]?._openMenu) {
            this._selectables[cur]._openMenu();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    refreshIfShowingDownloads() {
        if (this._currentDir()?.folder.get_uri() !== downloadsUri()) return;
        if (this._open) this._loadCurrentFolder();
        else this._finishClose();
    }

    playArrival(file, docks) {
        const primary = docks?.[0];
        if (this._destroyed || !primary || !this._getConfig().showDownloads || !animationsEnabled()) return;
        if (primary.isHidden) {
            primary.bounceDownloads();
            return;
        }
        this._arrivalQuery?.cancel();
        const request = new Gio.Cancellable();
        this._arrivalQuery = request;
        file.query_info_async('standard::icon,thumbnail::path', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_LOW, request, (f, result) => {
                if (request.is_cancelled()) return;
                this._arrivalQuery = null;
                let info = null;
                try { info = f.query_info_finish(result); } catch {}
                this._flyIn(primary, info);
            });
    }

    _flyIn(primary, info) {
        // The monitor, dock visibility or icon size may have changed during I/O.
        const cfg = this._getConfig();
        const rect = primary.getDownloadsAnchor()?.rect;
        if (!cfg.showDownloads || !animationsEnabled() || !rect || primary.isHidden) return;
        const size = Math.max(30, Math.round(cfg.iconSize * 0.78));
        const tx = Math.round(rect.x + (rect.w - size) * 0.5);
        const ty = Math.round(rect.y + (rect.h - size) * 0.5);
        const distance = clamp(size * 2.5, 76, 144);
        const flyer = buildFileThumb(info, null, size, 'aqua-arrival-flyer');
        flyer.set_pivot_point(0.5, 0.5);
        flyer.translation_x = tx + (cfg.position === 'left' ? distance : cfg.position === 'right' ? -distance : 0);
        flyer.translation_y = ty - (cfg.vertical ? 0 : distance);
        flyer.set_scale(1.12, 1.12);
        flyer.opacity = 0;
        this._flyers.add(flyer);
        Main.uiGroup.add_child(flyer);
        flyer.ease({
            opacity: 255, duration: 80, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => flyer.ease({
                opacity: 0, delay: 95, duration: 105, mode: Clutter.AnimationMode.EASE_IN_QUAD,
            }),
        });
        flyer.ease({
            translation_x: tx, translation_y: ty, scale_x: 0.45, scale_y: 0.45,
            duration: 290, mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
            onComplete: () => {
                this._flyers.delete(flyer);
                flyer.destroy();
                if (primary.container?.mapped) primary.bounceDownloads();
            },
        });
    }

    _cancelArrivals() {
        this._arrivalQuery?.cancel();
        this._arrivalQuery = null;
        for (const flyer of this._flyers) flyer.destroy();
        this._flyers.clear();
    }

    _settleMotion() {
        this._cancelArrivals();
        this._discardOutgoing();
        if (!this._open) {
            this._finishClose();
            return;
        }
        if (!this._actor) return;
        const reset = actor => {
            actor.remove_all_transitions();
            actor.translation_x = actor.translation_y = 0;
            actor.set_scale(1, 1);
            actor.opacity = 255;
        };
        reset(this._actor);
        for (const row of this._selectables) {
            if (this._isFan) {
                reset(row);
                reset(row._labelPill);
            }
            reset(row._thumb);
        }
        this._revealSelection(false);
    }

    _finishClose() {
        if (this._open || !this._activeHost) return;
        this._timers.cancel('close-watchdog');
        const host = this._activeHost;
        this._activeHost = this._anchorItem = this._anchorRect = null;
        this._rootFolder = this._rootIcon = this._viewOverride = null;
        this._dirStack = [];
        this._clearCurrentActor();
        this._onVisibilityChange?.(false, host, 'closed');
    }

    close(immediate = false, keepModal = false) {
        if (!keepModal) {
            this._modal.cancelSwallow(Main, true);
        }
        if (!this._open) {
            if (immediate) this._finishClose();
            return;
        }
        this._open = false;
        this._gen++;
        const pending = Boolean(this._cancellable);
        this._cancellable?.cancel();
        this._cancellable = null;
        this._detachStageCapture();
        this._swallowBtnInStack = 0;
        this._closeFileMenu();
        this._discardOutgoing();

        const actor = this._actor;
        if (immediate || !animationsEnabled() || !actor?.mapped) {
            this._finishClose();
            return;
        }
        if (pending) this._presented = null;
        Shell.util_set_hidden_from_pick(actor, true);
        this._onVisibilityChange?.(false, this._activeHost, 'dismissing');
        actor.remove_all_transitions();
        const finish = () => this._finishClose();
        this._timers.addOnce(340, finish, 'close-watchdog');
        if (this._isFan) {
            // Keep the final fade on the parent so a delayed or unmapped row
            // cannot end the entire collapse early.
            const rows = this._selectables;
            for (const [i, row] of rows.entries()) {
                row.remove_all_transitions();
                row._labelPill.remove_all_transitions();
                if (!row.opacity) continue;
                row._labelPill.ease({ opacity: 0, duration: 65, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
                row.ease({
                    translation_x: row._collapseTx, translation_y: row._collapseTy,
                    scale_x: 0.60, scale_y: 0.60,
                    duration: 145, delay: 3 * (rows.length - 1 - i),
                    mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
                });
            }
            actor.ease({
                opacity: 0, duration: 145 + 3 * (rows.length - 1),
                mode: Clutter.AnimationMode.EASE_IN_QUAD, onComplete: finish,
            });
        } else {
            actor.ease({
                ...this._panelOffset(), scale_x: 0.90, scale_y: 0.90, opacity: 0,
                duration: Math.round(75 + actor.opacity * 0.25),
                mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD, onComplete: finish,
            });
        }
    }

    destroy() {
        this._destroyed = true;
        try { this._lifetime.cancel(); } catch {}
        if (this._overviewSigId && Main.overview) {
            try { Main.overview.disconnect(this._overviewSigId); } catch {}
            this._overviewSigId = 0;
        }
        this._modal.destroy(Main);
        this.close(true);
        this._timers.removeAll();
        this._cancelArrivals();
        if (this._fileMenuAnchor) {
            try { this._fileMenuAnchor.destroy(); } catch {}
            this._fileMenuAnchor = null;
        }
        this._onVisibilityChange = null;
        this._getConfig = null;
        this._onSwitchDockMenu = null;
    }
}
