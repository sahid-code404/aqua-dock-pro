// Live compositor Clutter.Clone window previews with BMS Liquid Glass,
// CSD shadow cropping, monitor-aware pagination, close buttons (with full
// keyboard navigation), and optional window action menus.

import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import { actorContainsPoint, closePopupMenu, eventTargetActor, openPopupMenu } from '../compat/shell.js';
import { bindGlassStyle, buildSurfaceStyle, clearGlassBlur, setGlassBlur, styleAquaMenuItems, styleMenuSurface, surfaceBlurFlags } from '../core/blur.js';
import { _, format, ngettext } from '../core/i18n.js';
import {
    ModalSession,
    TimeoutGroup,
    animationsEnabled,
    syncMotionStyle,
    appWindowsForConfig,
    clamp,
} from '../core/utils.js';
import { previewPagePlan } from '../math/layout.js';

const GRACE_MS = 340;

function buildLiveThumbnail(win, maxW, maxH) {
    const actor = win.get_compositor_private?.();
    if (!actor) return null;
    const frame = win.get_frame_rect?.();
    const buf = win.get_buffer_rect?.() ?? frame;
    if (!frame || frame.width <= 0 || frame.height <= 0) return null;

    const scale = Math.min(maxW / frame.width, maxH / frame.height, 1);
    const w = Math.max(32, Math.round(frame.width * scale));
    const h = Math.max(24, Math.round(frame.height * scale));

    const clip = new St.Widget({
        style_class: 'aqua-preview-thumb',
        width: w,
        height: h,
        clip_to_allocation: true,
        layout_manager: new Clutter.FixedLayout(),
    });

    const clone = new Clutter.Clone({ source: actor });
    clone.set_size(Math.round(buf.width * scale), Math.round(buf.height * scale));
    clone.set_position(
        Math.round((buf.x - frame.x) * scale),
        Math.round((buf.y - frame.y) * scale)
    );
    clip.add_child(clone);
    return clip;
}

export class PreviewController {
    constructor({ monitorIndex, getConfig, getMonitor, onVisibilityChange }) {
        this._monitorIndex = monitorIndex;
        this._getConfig = getConfig;
        this._getMonitor = getMonitor;
        this._onVisibilityChange = onVisibilityChange;

        this._timers = new TimeoutGroup();
        this._winMenuModal = new ModalSession(this._timers, 'PreviewWindowMenu');
        this._box = null;
        this._closing = null;
        this._row = null;
        this._outgoing = null;
        this._pageCount = 1;
        this._focusables = [];
        this._winMenu = null;
        this._winMenuCaptureId = 0;

        this._app = null;
        this._anchorProvider = null;
        this._page = 0;
        this._forceAll = false;
        this._pointerInside = false;
        this._hidePending = false;
    }

    get isOpen() { return Boolean(this._box?.visible); }
    get isHiding() { return this._hidePending; }
    get pointerInside() { return this._pointerInside; }

    applySettings(cfg, keys = null) {
        if (!cfg) return;
        if (!animationsEnabled()) this._finishClosing();
        if (!cfg.showPreviews) {
            this.hide(true);
            return;
        }
        if (!this.isOpen) return;
        syncMotionStyle(this._box);
        if (!animationsEnabled()) {
            this._finishPage();
            for (const actor of [this._box, this._row]) {
                actor.remove_all_transitions();
                actor.opacity = 255;
                actor.set_scale(1, 1);
                actor.translation_x = actor.translation_y = 0;
            }
        }
        if (this._winMenu) styleMenuSurface(this._winMenu, cfg);
        const needRebuild = !keys ||
            keys.has('preview-text-color') ||
            keys.has('preview-size') ||
            keys.has('preview-window-mode') ||
            keys.has('preview-close-buttons') ||
            keys.has('preview-overflow-mode') ||
            keys.has('preview-page-size') ||
            keys.has('interface-text-scale') ||
            keys.has('high-contrast') ||
            keys.has('preview-blur-effect') ||
            keys.has('blur-effect');
        if (needRebuild && this._app) {
            this._show(this._app, this._anchorProvider, this._forceAll, false);
            return;
        }
        this._style(this._box, cfg);
        this._position();
    }

    _style(root, cfg) {
        const blur = surfaceBlurFlags(cfg).preview;
        const radius = clamp(cfg.previewRadius ?? 16, 0, 30);
        const fg = cfg.highContrast ? '#ffffff' : (cfg.previewTextColor || 'rgba(244,244,248,0.96)');
        bindGlassStyle(root, (_blurred, mode) => buildSurfaceStyle(mode, {
            highContrast: cfg.highContrast,
            blurOn: blur,
            color: cfg.previewBgColor,
            opacity: cfg.previewBgOpacity,
            radius,
            borderColor: cfg.previewBorderColor,
            borderWidth: cfg.previewBorderWidth,
            textColor: fg,
        }));
    }

    _resolveAnchor(anchorOrFn) {
        const raw = typeof anchorOrFn === 'function' ? anchorOrFn() : anchorOrFn;
        if (!raw) return null;
        if (raw.chipRect) return raw;
        return { chipRect: raw, tooltipRect: null };
    }

    /**
     * Cancel any pending preview timer (called immediately on pointer jitter or icon motion).
     */
    cancelPending() {
        this._timers.cancel('show');
    }

    schedule(app, anchorOrFn, isReady = null) {
        const cfg = this._getConfig();
        if (!cfg?.showPreviews || !app) return;
        this._timers.cancel('hide');
        this._hidePending = false;
        if (this._app === app && this.isOpen) {
            this.cancelPending();
            this._anchorProvider = anchorOrFn;
            this._position();
            return;
        }
        this._timers.addOnce(cfg.previewDelay ?? 500, () => {
            if (isReady && !isReady()) return;
            this._show(app, anchorOrFn, false, false);
        }, 'show');
    }

    showNow(app, anchorOrFn, focusKeyboard = false) {
        this._timers.cancel('show');
        this._timers.cancel('hide');
        this._hidePending = false;
        this._anchorProvider = anchorOrFn;
        this._show(app, anchorOrFn, true, focusKeyboard);
    }

    reposition() {
        if (this.isOpen) this._position();
    }

    scheduleHide(delayMs = GRACE_MS, reset = true) {
        this._timers.cancel('show');
        if (!this.isOpen) {
            this._hidePending = false;
            return;
        }
        if (this._hidePending && !reset) return;
        this._hidePending = true;
        this._timers.addOnce(Math.max(40, delayMs), () => {
            this._hidePending = false;
            if (!this._pointerInside && !this._winMenu?.isOpen)
                this.hide(false);
        }, 'hide');
    }

    hide(immediate = false) {
        this._timers.cancel('show');
        this._timers.cancel('hide');
        this._hidePending = false;
        this._timers.cancel('win-closed');
        this._closeWindowMenu(false);
        if (immediate || this._box) this._finishClosing();
        if (!this._box) return;
        const box = this._box;
        const app = this._app;
        this._box = this._app = this._anchorProvider = null;
        this._pointerInside = false;
        this._finishPage();
        this._row = this._pane = this._footer = null;
        for (const control of this._focusables) control.reactive = control.can_focus = false;
        this._focusables = [];
        this._onVisibilityChange?.(false);

        // Keep the window clones live until the last visible frame. Destroying
        // the container releases them and disconnects their window signals.
        box.reactive = box.can_focus = false;
        box.remove_all_transitions();
        this._closing = {box, app};
        if (immediate || !animationsEnabled() || !box.mapped) {
            this._finishClosing();
            return;
        }
        box.ease({
            opacity: 0, scale_x: 0.97, scale_y: 0.97,
            duration: 115,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => this._finishClosing(),
        });
    }

    _finishClosing() {
        if (!this._closing) return;
        const {box} = this._closing;
        this._closing = null;
        box.remove_all_transitions();
        clearGlassBlur(box);
        box.destroy();
    }

    _previewWindows(app, cfg, forceAll) {
        const all = appWindowsForConfig(app, cfg, this._monitorIndex);
        const activeWs = global.workspace_manager?.get_active_workspace?.() ?? null;
        const list = (forceAll || cfg.previewWindowMode === 'all')
            ? all
            : all.filter(w => {
                if (w.minimized) return true;
                try {
                    return activeWs && !w.is_on_all_workspaces() && w.get_workspace() !== activeWs;
                } catch { return false; }
            });
        return list.filter(w => {
            try {
                const r = w.get_frame_rect();
                return Boolean(w.get_compositor_private()) && r.width > 0 && r.height > 0;
            } catch { return false; }
        });
    }

    _show(app, anchorOrFn, forceAll, focusKeyboard, direction = 0) {
        const cfg = this._getConfig();
        const mon = this._getMonitor();
        if (!cfg || !mon) return;

        const resolved = this._resolveAnchor(anchorOrFn);
        if (!resolved?.chipRect || (!forceAll && (!cfg.showTooltip || !resolved.tooltipRect))) {
            this.hide(true);
            return;
        }

        const windows = this._previewWindows(app, cfg, forceAll);
        if (windows.length === 0) {
            this.hide(true);
            return;
        }

        const sameApp = this._app === app;
        this._app = app;
        this._anchorProvider = anchorOrFn;
        this._forceAll = forceAll;
        if (!sameApp) this._page = 0;

        this._rebuild(windows, cfg, mon, focusKeyboard, direction);
    }

    _createPanel(cfg) {
        const root = new St.BoxLayout({
            name: 'aquaPreviewBox',
            style_class: 'aqua-preview-box',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            can_focus: true,
            track_hover: true,
        });
        this._box = root;
        if (cfg.highContrast) root.add_style_class_name('aqua-high-contrast');
        syncMotionStyle(root);
        setGlassBlur(root, surfaceBlurFlags(cfg).preview);
        this._style(root, cfg);
        root.connect('notify::hover', () => {
            if (this._box !== root) return;
            this._pointerInside = root.hover;
            if (root.hover) {
                this._hidePending = false;
                this._timers.cancel('hide');
            } else {
                this.scheduleHide();
            }
        });
        root.connect('key-press-event', (_a, ev) => this._onKeyPress(ev, this._getConfig()));
        this._pane = new St.Widget({layout_manager: new Clutter.BinLayout(), clip_to_allocation: true});
        root.add_child(this._pane);
        Main.uiGroup.add_child(root);
        return root;
    }

    _rebuild(windows, cfg, mon, focusKeyboard, direction) {
        const wasOpen = this.isOpen;
        this._closeWindowMenu(false);
        this._finishPage();
        const oldRow = this._row;
        const samePanel = wasOpen && direction !== 0;
        if (wasOpen && !samePanel) {
            const focus = global.stage.get_key_focus();
            focusKeyboard ||= Boolean(focus && this._box.contains(focus));
            const old = this._box;
            this._box = this._footer = null;
            this._pointerInside = false;
            clearGlassBlur(old);
            old.destroy();
        }

        const thumbW = clamp(cfg.previewSize ?? 200, 80, 400);
        const thumbH = Math.round(thumbW * 0.64);
        const cardW = thumbW + 16;
        const pagedMode = cfg.previewOverflowMode === 'pages';
        const reqSize = pagedMode ? (cfg.previewPageSize ?? 4) : 4;
        const plan = previewPagePlan(windows.length, reqSize, this._page, mon.width, cardW);
        this._page = plan.page;
        this._pageCount = pagedMode ? plan.pageCount : 1;
        const root = this._box ?? this._createPanel(cfg);
        const fg = cfg.highContrast ? '#ffffff' : cfg.previewTextColor;
        // Keep page controls under the pointer even on a short last page.
        const slots = pagedMode && plan.paged ? plan.pageSize : plan.end - plan.start;
        this._pane.set_width(slots * cardW + (slots - 1) * 10);
        const row = new St.BoxLayout({
            style_class: 'aqua-preview-row',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_align: Clutter.ActorAlign.CENTER,
        });
        row.get_layout_manager().set_spacing(10);

        const focusables = [];
        const textScale = cfg.interfaceTextScale ?? 1;
        const fontCss = `color: ${fg};${textScale > 1.01 ? ` font-size: ${(0.92 * textScale).toFixed(2)}em;` : ''}`;
        const slice = windows.slice(plan.start, plan.end);

        for (const win of slice) {
            const card = new St.BoxLayout({
                style_class: 'aqua-preview-card',
                orientation: Clutter.Orientation.VERTICAL,
                reactive: true,
                can_focus: true,
                track_hover: true,
                width: cardW,
            });

            // Header row: title + optional close button
            const hdr = new St.BoxLayout({ style_class: 'aqua-preview-header', x_expand: true });
            const title = new St.Label({
                text: win.get_title?.() || this._app.get_name(),
                style_class: 'aqua-preview-title',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            title.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
            if (fontCss) title.set_style(fontCss);
            hdr.add_child(title);

            let closeBtn = null;
            if (cfg.previewCloseButtons) {
                closeBtn = new St.Button({
                    style_class: 'aqua-preview-close',
                    can_focus: true,
                    child: new St.Icon({ icon_name: 'window-close-symbolic', icon_size: 14 }),
                    accessible_name: _('Close Window'),
                });
                closeBtn.connect('clicked', () => {
                    try { win.delete(global.get_current_time()); } catch {}
                });
                hdr.add_child(closeBtn);
            }
            card.add_child(hdr);

            const thumb = buildLiveThumbnail(win, thumbW, thumbH);
            if (thumb) {
                const holder = new St.Bin({
                    style_class: 'aqua-preview-thumb-wrap',
                    width: thumbW,
                    height: thumbH,
                    child: thumb,
                });
                card.add_child(holder);
            }

            const activate = () => {
                try {
                    if (win.minimized) win.unminimize();
                    Main.activateWindow(win);
                } catch {}
                this.hide(false);
            };

            card.connect('button-press-event', (_a, ev) => {
                const btn = ev.get_button();
                if (btn === Clutter.BUTTON_PRIMARY) {
                    card.add_style_pseudo_class('active');
                    activate();
                    return Clutter.EVENT_STOP;
                }
                if (btn === Clutter.BUTTON_MIDDLE) {
                    try { win.delete(global.get_current_time()); } catch {}
                    return Clutter.EVENT_STOP;
                }
                if (btn === Clutter.BUTTON_SECONDARY && this._getConfig().previewWindowActions) {
                    this._openWindowMenu(card, win);
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });
            card._activate = activate;
            card._win = win;

            // Live refresh if window closes while preview is visible
            win.connectObject('unmanaging', () => {
                if (this._row !== row) return;
                this._timers.addIdle(() => {
                    if (this._row === row && this.isOpen)
                        this._show(this._app, this._anchorProvider, this._forceAll, false);
                }, undefined, 'win-closed');
            }, row);

            row.add_child(card);
            focusables.push(card);
            if (closeBtn) focusables.push(closeBtn);
        }
        this._pane.add_child(row);
        this._row = row;
        if (samePanel) {
            for (const item of this._focusables) item.reactive = item.can_focus = false;
            this._footer?.destroy();
            this._footer = null;
            this._transitionPage(oldRow, direction);
        }

        if (pagedMode && plan.paged) {
            const nav = new St.BoxLayout({style_class: 'aqua-preview-nav', x_align: Clutter.ActorAlign.CENTER});
            const addButton = (label, step, enabled) => {
                const button = new St.Button({
                    label,
                    style_class: 'aqua-preview-page-btn',
                    can_focus: enabled,
                    reactive: enabled,
                });
                if (enabled) {
                    button.connect('clicked', () => this._turnPage(step));
                    focusables.push(button);
                } else {
                    button.add_style_pseudo_class('insensitive');
                }
                nav.add_child(button);
            };
            addButton('‹', -1, plan.page > 0);
            nav.add_child(new St.Label({
                text: format(_('Page %1$d of %2$d'), plan.page + 1, plan.pageCount),
                style_class: 'aqua-preview-page-status',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            addButton('›', 1, plan.page + 1 < plan.pageCount);
            this._footer = nav;
        } else if (!pagedMode && plan.remaining > 0) {
            this._footer = new St.Label({
                text: format(ngettext('+%d more window', '+%d more windows', plan.remaining), plan.remaining),
                style_class: 'aqua-preview-more',
                x_align: Clutter.ActorAlign.CENTER,
            });
        }
        if (this._footer) root.add_child(this._footer);

        this._focusables = focusables;
        this._position();
        if (!this._box) return;
        if (!wasOpen) {
            this._onVisibilityChange?.(true);
            this._enter(root, cfg.position);
        }
        if (focusKeyboard && cfg.previewKeyboardNavigation) focusables[0]?.grab_key_focus();
    }

    _enter(root, position) {
        const side = position === 'left' ? -1 : position === 'right' ? 1 : 0;
        root.set_pivot_point((1 + side) / 2, side ? 0.5 : 1);
        const previous = this._closing?.app === this._app ? this._closing.box : null;
        if (root.mapped && animationsEnabled()) {
            const scale = previous?.scale_x ?? 0.96;
            root.set_scale(scale, scale);
            root.translation_x = previous?.translation_x ?? side * 6;
            root.translation_y = previous?.translation_y ?? (side ? 0 : 6);
            root.opacity = previous?.opacity ?? 0;
            root.ease({
                scale_x: 1, scale_y: 1, translation_x: 0, translation_y: 0, opacity: 255,
                duration: previous ? 110 : 165,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }
        this._finishClosing();
    }

    _transitionPage(previous, direction) {
        if (!animationsEnabled() || !previous.mapped) {
            previous.destroy();
            return;
        }
        const offset = direction * Math.min(28, this._pane.width * 0.09);
        this._outgoing = previous;
        previous.ease({
            translation_x: -offset, opacity: 0,
            duration: 115, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => this._finishPage(),
        });
        this._row.translation_x = offset;
        this._row.opacity = 0;
        this._row.ease({
            translation_x: 0, opacity: 255,
            duration: 155, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    _finishPage() {
        this._outgoing?.destroy();
        this._outgoing = null;
    }

    _turnPage(delta) {
        const next = this._page + delta;
        if (!this._app || next < 0 || next >= this._pageCount) return;
        this._page = next;
        this._show(this._app, this._anchorProvider, this._forceAll, true, delta);
    }

    _onKeyPress(ev, cfg) {
        const sym = ev.get_key_symbol();
        if (sym === Clutter.KEY_Escape) {
            this.hide(false);
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Page_Up) { this._turnPage(-1); return Clutter.EVENT_STOP; }
        if (sym === Clutter.KEY_Page_Down) { this._turnPage(1); return Clutter.EVENT_STOP; }

        const list = this._focusables;
        if (!list.length) return Clutter.EVENT_PROPAGATE;
        const focused = global.stage?.get_key_focus?.();
        const cur = list.indexOf(focused);

        if (sym === Clutter.KEY_Left || sym === Clutter.KEY_Up) {
            list[(cur <= 0 ? list.length - 1 : cur - 1)].grab_key_focus();
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Right || sym === Clutter.KEY_Down) {
            list[(cur < 0 || cur >= list.length - 1 ? 0 : cur + 1)].grab_key_focus();
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Home) { list[0].grab_key_focus(); return Clutter.EVENT_STOP; }
        if (sym === Clutter.KEY_End) { list[list.length - 1].grab_key_focus(); return Clutter.EVENT_STOP; }
        if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter || sym === Clutter.KEY_space) {
            if (focused?._activate) { focused._activate(); return Clutter.EVENT_STOP; }
        }
        const menuKey = sym === Clutter.KEY_Menu ||
            (sym === Clutter.KEY_F10 && Boolean(ev.get_state() & Clutter.ModifierType.SHIFT_MASK));
        if (menuKey && cfg.previewWindowActions && focused?._win) {
            this._openWindowMenu(focused, focused._win);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _openWindowMenu(anchor, win) {
        this._closeWindowMenu();
        const cfg = this._getConfig();
        const side = cfg.position === 'left' ? St.Side.LEFT
            : cfg.position === 'right' ? St.Side.RIGHT : St.Side.BOTTOM;
        const menu = new PopupMenu.PopupMenu(anchor, 0.5, side);
        this._winMenu = menu;
        menu.actor.name = 'aquaMenu';
        menu.actor.add_style_class_name('aqua-menu');
        menu.actor.add_style_class_name(`aqua-menu-${cfg.position || 'bottom'}`);
        if (cfg.highContrast) menu.actor.add_style_class_name('aqua-high-contrast');
        styleMenuSurface(menu, cfg);

        menu.addAction(_('Activate'), () => {
            try {
                if (win.minimized) win.unminimize();
                Main.activateWindow(win);
            } catch {}
            this.hide(true);
        });
        menu.addAction(_('Move to Current Workspace'), () => {
            try {
                const ws = global.workspace_manager.get_active_workspace();
                win.change_workspace(ws);
                Main.activateWindow(win);
            } catch {}
            this.hide(true);
        });

        const nMon = Main.layoutManager?.monitors?.length ?? 1;
        if (nMon > 1) {
            for (let i = 0; i < nMon; i++) {
                menu.addAction(format(_('Move to Monitor %d'), i + 1), () => {
                    try { win.move_to_monitor(i); } catch {}
                    this.hide(true);
                });
            }
        }
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction(_('Close Window'), () => {
            try { win.delete(global.get_current_time()); } catch {}
        });
        styleAquaMenuItems(menu);

        Main.uiGroup.add_child(menu.actor);
        this._winMenuModal.push(Main);
        this._winMenuCaptureId = global.stage.connect('captured-event', (_s, ev) => {
            if (!this._winMenu || this._winMenu !== menu || !menu.isOpen)
                return Clutter.EVENT_PROPAGATE;
            if (ev.type() === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this._closeWindowMenu();
                return Clutter.EVENT_STOP;
            }
            if (ev.type() === Clutter.EventType.BUTTON_PRESS) {
                const [sx, sy] = ev.get_coords();
                const src = eventTargetActor(ev);
                const mBox = menu.box ?? menu.actor;
                if ((src && mBox?.contains(src)) || actorContainsPoint(mBox, sx, sy))
                    return Clutter.EVENT_PROPAGATE;
                const btn = ev.get_button();
                this._closeWindowMenu(true, true);
                this._winMenuModal.swallowRelease(Main, btn, () => Boolean(this._winMenu?.isOpen));
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        menu.connect('open-state-changed', (_m, open) => {
            if (!open) {
                this._timers.addIdle(() => {
                    if (this._winMenu === menu) this._closeWindowMenu();
                }, undefined, 'close-wmenu');
            }
        });
        openPopupMenu(menu, animationsEnabled());
    }

    _closeWindowMenu(rearmHide = true, keepModal = false) {
        if (this._winMenuCaptureId) {
            try { global.stage.disconnect(this._winMenuCaptureId); } catch {}
            this._winMenuCaptureId = 0;
        }
        if (!keepModal) {
            this._winMenuModal.cancelSwallow(Main, false);
            this._winMenuModal.pop(Main);
        }
        if (!this._winMenu) return;
        const m = this._winMenu;
        this._winMenu = null;
        try { closePopupMenu(m, false); } catch {}
        try { m.destroy(); } catch {}
        if (rearmHide && this.isOpen && !this._pointerInside)
            this.scheduleHide();
    }

    _position() {
        const resolved = this._resolveAnchor(this._anchorProvider);
        if (!this._box || !resolved?.chipRect) return;
        const cfg = this._getConfig();
        const mon = this._getMonitor();
        if (!mon) return;
        const tip = resolved.tooltipRect;
        if (!this._forceAll && !tip) {
            this.hide(true);
            return;
        }

        const [, natW] = this._box.get_preferred_width(-1);
        const [, natH] = this._box.get_preferred_height(natW);
        const w = Math.ceil(natW);
        const h = Math.ceil(natH);
        const topInset = mon.topInset ?? 0;
        const a = resolved.chipRect;
        const gap = 10;

        let x, y;
        if (cfg.position === 'left') {
            x = tip ? tip.x : (a.x + a.w + 14);
            if (tip) {
                const aboveY = tip.y - h - gap;
                y = aboveY >= mon.y + topInset + 8 ? aboveY : (tip.y + tip.h + gap);
            } else {
                y = a.y + (a.h - h) * 0.5;
            }
        } else if (cfg.position === 'right') {
            x = tip ? (tip.x + tip.w - w) : (a.x - w - 14);
            if (tip) {
                const aboveY = tip.y - h - gap;
                y = aboveY >= mon.y + topInset + 8 ? aboveY : (tip.y + tip.h + gap);
            } else {
                y = a.y + (a.h - h) * 0.5;
            }
        } else {
            // Always centered horizontally over the anchored tooltip/icon and directly above the tooltip
            const cx = tip ? (tip.x + tip.w * 0.5) : (a.x + a.w * 0.5);
            x = cx - w * 0.5;
            y = tip ? (tip.y - h - gap) : (a.y - h - 12);
        }

        x = clamp(Math.round(x), mon.x + 8, mon.x + mon.width - w - 8);
        y = clamp(Math.round(y), mon.y + topInset + 8, mon.y + mon.height - h - 8);
        this._box.set_position(x, y);
    }

    destroy() {
        this.hide(true);
        this._winMenuModal.destroy(Main);
        this._timers.removeAll();
        this._getConfig = null;
        this._getMonitor = null;
        this._onVisibilityChange = null;
    }
}
