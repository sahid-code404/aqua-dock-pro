import Cairo from 'gi://cairo';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    actorGlassMode,
    bindGlassStyle,
    buildSurfaceStyle,
    clearGlassBlur,
    setGlassBlur,
    surfaceBlurFlags,
} from '../core/blur.js';
import { TimeoutGroup, animationsEnabled, clamp, parseRgbaUnit } from '../core/utils.js';

const WARM_WINDOW_US = 350 * 1000;
const BMS_IDLE_UNMAP_MS = 1500;
const CARET_W = 18;
const CARET_H = 7;
const PILL_PAD_X = 26;
const PILL_PAD_Y = 8;

export class TooltipController {
    constructor(getConfig, getMonitor, onDelayedShow) {
        this._onDelayedShow = onDelayedShow;
        this._getConfig = getConfig;
        this._getMonitor = getMonitor;
        this._timers = new TimeoutGroup();
        this._visible = false;
        this._fading = false;
        this._lastShownUs = 0;
        this._currentKey = null;
        this._anchorRect = null;
        this._dockGeom = null;
        this._measuredText = null;
        this._cachedW = 60;
        this._cachedH = 26;
        this._caretFill = [0.22, 0.22, 0.26, 0.30];
        this._lastBlurOn = null;
        this._lastPosX = NaN;
        this._lastPosY = NaN;
        this._lastPosW = -1;
        this._lastPosH = -1;
        this._lastAx = NaN;
        this._lastAy = NaN;
        this._lastAw = NaN;
        this._lastAh = NaN;
        this._lastCaretX = NaN;
        this._lastCaretY = NaN;
        this._lastShowCaret = null;
        this._lastMaxW = 0;
        this._baseLabelStyle = '';
        this._textSizeCache = new Map();
        this._pillBox = new Clutter.ActorBox();

        this._label = new St.Label({
            style_class: 'aqua-tooltip-label',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._label.clutter_text.set_line_wrap(false);
        this._label.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);

        this._inner = new St.Bin({
            style_class: 'aqua-tooltip-inner',
            reactive: false,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: this._label,
        });

        // Move the glass with the icon. The entrance slide runs on its child.
        this._pill = new St.Bin({
            name: 'aquaTooltip',
            style_class: 'aqua-tooltip',
            reactive: false,
            visible: false,
            opacity: 0,
            child: this._inner,
        });
        this._pill.set_position(0, 0);
        Main.uiGroup.add_child(this._pill);

        this._caret = new St.DrawingArea({
            name: 'aquaTooltipCaret',
            style_class: 'aqua-tooltip-caret',
            reactive: false,
            visible: false,
            opacity: 0,
            width: CARET_W,
            height: CARET_H,
        });
        this._caret.set_position(0, 0);
        this._caret.connect('repaint', area => this._drawCaret(area));
        this._pill.bind_property('opacity', this._caret, 'opacity', GObject.BindingFlags.SYNC_CREATE);
        Main.uiGroup.add_child(this._caret);

        this.applyStyle();
    }

    _drawCaret(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        const mid = w * 0.5;
        const [r, g, b, a] = this._caretFill;
        cr.newPath();
        cr.moveTo(1, 0);
        cr.lineTo(mid - 2.2, h - 1.5);
        cr.curveTo(mid - 0.8, h, mid + 0.8, h, mid + 2.2, h - 1.5);
        cr.lineTo(w - 1, 0);
        cr.closePath();
        cr.setSourceRGBA(r, g, b, a);
        cr.fill();
        cr.$dispose();
    }

    applyStyle() {
        const cfg = this._getConfig();
        if (!cfg || !this._pill) return;

        if (!cfg.showTooltip || (this._fading && !animationsEnabled())) this.hide(true, true);
        if (!animationsEnabled()) {
            for (const actor of [this._label, this._pill, this._inner])
                actor.remove_all_transitions();
            this._label.opacity = 255;
            this._inner.translation_x = this._inner.translation_y = 0;
            this._pill.opacity = this._visible ? 255 : 0;
        }
        const useMenu = Boolean(cfg.tooltipUseMenuTheme);
        const radius = useMenu ? cfg.menuRadius : cfg.tooltipRadius;
        const bgColor = useMenu ? cfg.menuBgColor : cfg.tooltipBgColor;
        const bgOpacity = useMenu ? cfg.menuBgOpacity : cfg.tooltipBgOpacity;
        const fg = cfg.highContrast
            ? '#ffffff'
            : (useMenu ? cfg.menuTextColor : cfg.tooltipTextColor);
        const bw = useMenu ? cfg.menuBorderWidth : cfg.tooltipBorderWidth;
        const bc = useMenu ? cfg.menuBorderColor : cfg.tooltipBorderColor;

        const scale = cfg.interfaceTextScale ?? 1;
        const fontCss = scale > 1.01 ? ` font-size: ${scale.toFixed(2)}em;` : '';
        const blur = surfaceBlurFlags(cfg).tooltip;

        const prevBlur = this._lastBlurOn;
        this._lastBlurOn = blur;
        setGlassBlur(this._pill, blur, true);
        if (prevBlur !== null && prevBlur !== blur && this._pill.get_parent() === Main.uiGroup) {
            if (this._fading) this.hide(true, true);
            this._pill.remove_all_transitions();
            this._inner.remove_all_transitions();
            this._inner.translation_x = this._inner.translation_y = 0;
            this._pill.opacity = this._visible ? 255 : 0;
            Main.uiGroup.remove_child(this._pill);
            Main.uiGroup.add_child(this._pill);
        }
        this._caretFill = cfg.highContrast
            ? [0.05, 0.05, 0.06, 0.96]
            : parseRgbaUnit(bgColor, bgOpacity);
        this._caret.queue_repaint();
        bindGlassStyle(this._pill, (_blurred, mode) => {
            // Blur My Shell can attach after the pointer has stopped moving.
            if (this._visible && this._lastShowCaret !== this._needsCaret(cfg, mode))
                this._timers.addBeforeRedraw(() => this.reposition(this._anchorRect), 'caret');
            return buildSurfaceStyle(mode, {
                highContrast: cfg.highContrast,
                blurOn: blur,
                color: bgColor,
                opacity: bgOpacity,
                radius,
                borderColor: bc,
                borderWidth: bw,
            });
        });

        this._inner?.set_style(`border-radius: ${radius}px;`);
        this._baseLabelStyle = `color: ${fg};${fontCss}`;
        this._label.set_style(this._baseLabelStyle);
        this._lastMaxW = 0;
        this._measuredText = null;
        this._textSizeCache.clear();
        this._lastPosX = NaN;
        this._lastPosY = NaN;
        this._lastPosW = -1;
        this._lastPosH = -1;
        this._lastAx = NaN;
        if (this._visible && this._anchorRect)
            this.reposition(this._anchorRect, this._dockGeom);
    }

    _needsCaret(cfg, mode) {
        return cfg.position === 'bottom' && mode !== 'liquid';
    }

    get isFading() {
        return this._fading && !this._visible;
    }

    getVisualRect() {
        if (!this._visible || !this._pill || !this._pill.visible || this._pill.opacity < 8)
            return null;
        const totalH = this._lastShowCaret ? (this._cachedH + CARET_H) : this._cachedH;
        return {
            x: Math.round(this._lastPosX),
            y: Math.round(this._lastPosY),
            w: Math.round(this._cachedW),
            h: Math.round(totalH),
        };
    }

    show(key, text, anchorRect, dockGeom = null) {
        const cfg = this._getConfig();
        if (!cfg?.showTooltip || !text) {
            this.hide(true);
            return;
        }

        this._anchorRect = anchorRect;
        if (dockGeom) this._dockGeom = dockGeom;
        if (this._visible && this._currentKey === key && this._label.text === text) {
            this.reposition(anchorRect, dockGeom);
            return;
        }

        this._currentKey = key;
        const nowUs = GLib.get_monotonic_time();
        const warm = this._visible || (nowUs - this._lastShownUs) < WARM_WINDOW_US;
        const delay = warm ? 0 : (cfg.tooltipDelay ?? 0);

        const present = () => {
            if (this._currentKey !== key || !this._pill?.get_stage()) return;
            this._timers.cancel('idle-unmap');
            const wasVisible = this._visible;
            const animate = animationsEnabled();
            this._visible = true;
            this._fading = false;
            if (this._label.text !== text) {
                this._label.text = text;
                this._measuredText = null;
                if (animate && wasVisible) {
                    this._label.opacity = 210;
                    this._label.ease({opacity: 255, duration: 95, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
                }
            }
            if (!this._pill.visible) this._pill.show();
            this.reposition(this._anchorRect, this._dockGeom);
            this._lastShownUs = GLib.get_monotonic_time();

            if (wasVisible) return;
            this._pill.remove_all_transitions();
            this._inner.remove_all_transitions();
            if (animate && this._pill.mapped) {
                if (!this._pill.opacity) {
                    const pos = this._getConfig().position;
                    this._inner.translation_x = pos === 'left' ? -5 : pos === 'right' ? 5 : 0;
                    this._inner.translation_y = pos === 'bottom' ? 5 : 0;
                }
                const motion = {duration: 100, mode: Clutter.AnimationMode.EASE_OUT_CUBIC};
                this._inner.ease({...motion, translation_x: 0, translation_y: 0});
                this._pill.ease({...motion, opacity: 255});
            } else {
                this._inner.translation_x = this._inner.translation_y = 0;
                this._pill.opacity = 255;
            }
        };

        if (delay <= 0) {
            this._timers.cancel('show');
            present();
        } else {
            this._timers.addOnce(delay, () => {
                present();
                if (this._visible) this._onDelayedShow?.();
            }, 'show');
        }
    }

    reposition(anchorRect, dockGeom = null) {
        if (!anchorRect) return;
        this._anchorRect = anchorRect;
        if (dockGeom) this._dockGeom = dockGeom;
        if ((!this._visible && !this._fading) || !this._pill?.get_stage()) return;
        const cfg = this._getConfig();
        const mode = this._pill._aquaLastGlassMode ?? actorGlassMode(this._pill);
        const showCaret = this._needsCaret(cfg, mode);
        const txt = this._label.text;
        if (this._measuredText === txt && showCaret === this._lastShowCaret &&
            anchorRect.x === this._lastAx && anchorRect.y === this._lastAy &&
            anchorRect.w === this._lastAw && anchorRect.h === this._lastAh &&
            Number.isFinite(this._lastPosX))
            return;
        this._lastAx = anchorRect.x;
        this._lastAy = anchorRect.y;
        this._lastAw = anchorRect.w;
        this._lastAh = anchorRect.h;

        const mon = this._dockGeom?.monitor ?? this._getMonitor();
        if (!mon) return;

        const maxW = Math.max(120, Math.min(380, mon.width - 24));
        if (this._lastMaxW !== maxW) {
            this._lastMaxW = maxW;
            this._measuredText = null;
            this._textSizeCache.clear();
            this._label.set_style(`${this._baseLabelStyle || ''} max-width: ${maxW - PILL_PAD_X - 2}px;`);
        }

        // Reuse Pango measurements across repeated sweeps.
        if (this._measuredText !== txt) {
            let dims = this._textSizeCache.get(txt);
            if (!dims) {
                const [, natLabelW] = this._label.get_preferred_width(-1);
                const [, natLabelH] = this._label.get_preferred_height(natLabelW);
                dims = {
                    w: Math.min(maxW, Math.max(44, Math.ceil(natLabelW) + PILL_PAD_X)),
                    h: Math.max(26, Math.ceil(natLabelH) + PILL_PAD_Y),
                };
                if (this._textSizeCache.size >= 64) this._textSizeCache.clear();
                this._textSizeCache.set(txt, dims);
            }
            this._cachedW = dims.w;
            this._cachedH = dims.h;
            this._measuredText = txt;
        }

        const w = this._cachedW;
        const h = this._cachedH;
        const topInset = mon.topInset ?? 0;
        const totalH = showCaret ? (h + CARET_H) : h;

        const iconCx = anchorRect.x + anchorRect.w * 0.5;
        const magOn = (cfg.zoomMax ?? 1) > 1.001;
        const distTop = this._dockGeom?.distanceTop ?? 10;
        const gap = magOn ? 10 : (distTop + 10);

        let x, y;
        if (cfg.position === 'left') {
            x = anchorRect.x + anchorRect.w + gap;
            y = anchorRect.y + (anchorRect.h - h) * 0.5;
        } else if (cfg.position === 'right') {
            x = anchorRect.x - w - gap;
            y = anchorRect.y + (anchorRect.h - h) * 0.5;
        } else {
            x = iconCx - w * 0.5;
            y = anchorRect.y - totalH - gap;
        }

        x = clamp(Math.round(x), mon.x + 6, mon.x + mon.width - w - 6);
        y = clamp(Math.round(y), mon.y + topInset + 6, mon.y + mon.height - totalH - 6);

        if (w !== this._lastPosW || h !== this._lastPosH) {
            this._lastPosW = w;
            this._lastPosH = h;
            this._pill.set_size(w, h);
            // Blur My Shell reads the allocation before the usual layout pass.
            if (this._pill.mapped) {
                this._pillBox.init_rect(0, 0, w, h);
                this._pill.allocate(this._pillBox);
            }
        }
        if (x !== this._lastPosX || y !== this._lastPosY) {
            this._lastPosX = x;
            this._lastPosY = y;
            this._pill.translation_x = x;
            this._pill.translation_y = y;
        }

        if (showCaret) {
            const r = Math.min(13, Math.floor(h * 0.5));
            const caretX = x + clamp(
                Math.round(iconCx - x - CARET_W * 0.5),
                r,
                Math.max(r, w - r - CARET_W)
            );
            const caretY = y + h - 1;
            if (caretX !== this._lastCaretX || caretY !== this._lastCaretY || this._lastShowCaret !== true) {
                this._lastCaretX = caretX;
                this._lastCaretY = caretY;
                this._caret.translation_x = caretX;
                this._caret.translation_y = caretY;
            }
            if (this._lastShowCaret !== true) {
                this._lastShowCaret = true;
                this._caret.show();
            }
        } else if (this._lastShowCaret !== false) {
            this._lastShowCaret = false;
            this._caret.hide();
        }
    }

    hide(immediate = false, unmapNow = false) {
        this._timers.cancel('show');
        this._timers.cancel('caret');
        this._currentKey = null;
        if (!this._pill) return;
        if (!this._visible && !this._fading) {
            if (unmapNow) {
                this._timers.cancel('idle-unmap');
                this._pill.hide();
            }
            return;
        }
        if (this._fading && !immediate && !unmapNow) return;
        this._visible = false;
        this._lastShownUs = GLib.get_monotonic_time();
        this._pill.remove_all_transitions();

        const finishHide = () => {
            if (this._visible || !this._pill) return;
            this._fading = false;
            this._pill.opacity = 0;
            this._caret.hide();
            this._lastShowCaret = null;
            if (unmapNow || this._pill._aquaLastGlassMode === 'none') {
                this._pill.hide();
            } else {
                // Reuse a warm backdrop across short menu and hover changes.
                this._timers.addOnce(BMS_IDLE_UNMAP_MS, () => this._pill.hide(), 'idle-unmap');
            }
        };
        if (immediate || !this._pill.mapped || !animationsEnabled()) {
            finishHide();
            return;
        }
        this._fading = true;
        this._pill.ease({
            opacity: 0,
            duration: 110,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: finishHide,
        });
    }

    destroy() {
        this._timers.removeAll();
        this._visible = false;
        this._currentKey = null;
        if (this._caret) {
            try { this._caret.destroy(); } catch {}
            this._caret = null;
        }
        if (this._pill) {
            this._pill.remove_all_transitions();
            this._pill.hide();
            clearGlassBlur(this._pill);
            try { this._pill.destroy(); } catch {}
            this._pill = null;
            this._inner = null;
        }
        this._label = null;
        this._getConfig = null;
        this._getMonitor = null;
        this._onDelayedShow = null;
    }
}
