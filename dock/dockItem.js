// Magnification, bounce and press feedback affect the inner visual only.
// Indicators follow the icon along the dock but stay on the pill baseline.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';

import { format, ngettext } from '../core/i18n.js';
import { animationsEnabled, logError, sameIcon } from '../core/utils.js';
import { indicatorLayout } from '../math/layout.js';
import {
    enumerateRecent,
    iconForFileInfo,
    thumbnailUriForFileInfo,
} from '../services/fileService.js';
import { createIcon } from '../ui/icons.js';

// A reversal must start at the current opacity and scale. Only initialize
// from zero when a mark was fully hidden.
function showMark(actor, show, animate = animationsEnabled()) {
    if (!actor) return;
    actor.remove_all_transitions();
    if (!animate || !actor.get_parent()?.mapped) {
        actor.visible = show;
        actor.opacity = show ? 255 : 0;
        actor.set_scale(1, 1);
        return;
    }
    if (show && !actor.visible) {
        actor.opacity = 0;
        actor.set_scale(0.76, 0.76);
        actor.show();
    }
    const scale = show ? 1 : 0.8;
    actor.ease({
        opacity: show ? 255 : 0,
        scale_x: scale, scale_y: scale,
        duration: show ? 150 : 100,
        mode: show ? Clutter.AnimationMode.EASE_OUT_CUBIC : Clutter.AnimationMode.EASE_OUT_QUAD,
        onComplete: () => { if (!show) actor.hide(); },
    });
}

// Stack cards are drawn back to front.
const STACK_LAYERS = [
    { scale: 0.72, rot: -9.5, dx: -0.09, dy: -0.17, opacity: 175 },
    { scale: 0.80, rot:  7.5, dx:  0.09, dy: -0.11, opacity: 208 },
    { scale: 0.89, rot: -3.2, dx: -0.03, dy: -0.05, opacity: 236 },
    { scale: 0.96, rot:  0.0, dx:  0.0,  dy:  0.03, opacity: 255 },
];

export const DockItem = GObject.registerClass({
    GTypeName: 'AquaDockItemV4',
}, class DockItem extends St.Widget {
    _init(entry, cfg, iconSize) {
        super._init({
            style_class: 'aqua-item',
            reactive: false,
            can_focus: true,
            track_hover: false,
            clip_to_allocation: false,
            layout_manager: new Clutter.FixedLayout(),
        });

        this.set_pivot_point(0.5, 0.5);
        this.entry = entry;
        this._cfg = cfg;
        this._iconSize = iconSize;
        this._imageSize = 0;
        this._geom = null;
        this._dragging = false;
        this._focused = false;
        this._pressed = false;
        this._menuActive = false;
        this._dimmed = false;
        this._tSx = 1;
        this._tSy = 1;
        this._along = this._cross = 0;
        this._stackCancellable = null;
        this._stackBuiltUri = null;
        this._stackSig = '';
        this._fadingStack = null;
        this._lastIndKey = '';
        this._lastBadgeKey = '';
        this._lastGeomKey = '';

        // Inner visual layer receives magnification scale + hover lift + bounce
        this._visual = new St.Widget({
            style_class: 'aqua-item-visual',
            reactive: false,
            clip_to_allocation: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        this.add_child(this._visual);

        this._icon = createIcon({
            style_class: 'aqua-item-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._visual.add_child(this._icon);

        this._stackBox = null;
        this._badge = null;
        this._badgeLabel = null;
        this._indicatorBox = null;

        this.configureGeometry(iconSize, cfg);
        this.updateEntry(entry, cfg);
    }

    get isDragging() { return this._dragging; }
    set isDragging(val) {
        this.remove_transition('opacity');
        this._dragging = Boolean(val);
        this.opacity = this._dragging ? 0 : 255;
    }

    setKeyboardFocused(focused) {
        if (this._focused === focused) return;
        this._focused = focused;
        if (focused) this._visual.add_style_class_name('aqua-item-focused');
        else this._visual.remove_style_class_name('aqua-item-focused');
    }

    setPressed(pressed) {
        this._pressed = Boolean(pressed);
        this._syncPress();
    }

    setMenuActive(active) {
        this._menuActive = Boolean(active);
        this._syncPress();
    }

    _syncPress(immediate = false) {
        const dim = this._pressed || this._menuActive;
        if (!immediate && this._dimmed === dim) return;
        this._dimmed = dim;
        // A brightness effect flattens the magnified subtree into a tile-sized
        // texture. Change opacity directly so the source texture stays sharp.
        const actor = this._stackBox ?? this._icon;
        const opacity = dim ? 201 : 255;
        if (immediate || !actor.mapped || !animationsEnabled()) {
            actor.remove_transition('opacity');
            actor.opacity = opacity;
        } else {
            actor.ease({opacity, duration: dim ? 60 : 110, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
        }
    }

    playEntrance(returning = false) {
        this.remove_all_transitions();
        this.can_focus = true;
        if (!animationsEnabled() || !this.mapped) {
            this.opacity = 255;
            this.set_scale(1, 1);
            return;
        }
        if (!returning) {
            this.opacity = 0;
            this.set_scale(0.86, 0.86);
        }
        this.ease({
            opacity: 255, scale_x: 1, scale_y: 1,
            duration: 180, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    playExit(onComplete) {
        this.can_focus = false;
        this.ease({
            opacity: 0, scale_x: 0.8, scale_y: 0.8,
            duration: 115, mode: Clutter.AnimationMode.EASE_OUT_QUAD, onComplete,
        });
    }

    configureGeometry(iconSize, cfg, geom = null) {
        this._cfg = cfg;
        this._iconSize = iconSize;
        if (geom) this._geom = geom;

        const geomKey = `${iconSize}|${cfg.position}|` +
            `${geom?.dockH ?? cfg.dockH ?? 0}|${geom?.iconCrossOffset ?? 0}`;
        if (geomKey === this._lastGeomKey) {
            this._updateIndicators();
            this._updateBadge();
            return;
        }
        this._lastGeomKey = geomKey;

        this.set_size(iconSize, iconSize);
        this._visual.set_size(iconSize, iconSize);
        this._visual.set_position(0, 0);

        // Anchor the scale pivot to the screen-facing edge.
        this._pivotX = cfg.position === 'left' ? 0 : cfg.position === 'right' ? 1 : 0.5;
        this._pivotY = cfg.vertical ? 0.5 : 1;
        this._visual.set_pivot_point(this._pivotX, this._pivotY);
        this._aligned = false;
        this._sizeIcon(iconSize);

        this._updateIndicators();
        this._updateBadge();
    }

    // St.Icon resolves the theme and monitor scale. Request the exact pixel
    // footprint when stationary, with a single larger texture during the sweep.
    _sizeIcon(size) {
        this._imageSize = size;
        if (this._stackBox) {
            this._layoutStackChildren();
        } else {
            this._icon.icon_size = size;
            this._icon.set_size(size, size);
        }
        this._alignImage();
    }

    _alignImage() {
        const image = this._stackBox ?? this._icon;
        if (!this._aligned) {
            image.set_translation(0, 0, 0);
            const ratio = this._iconSize / this._imageSize;
            image.set_scale(ratio, ratio);
            return;
        }
        const size = this._iconSize;
        // Align the resting image to whole stage pixels without quantizing
        // pointer motion, the badge or the glass beneath it.
        const x = (this._cfg.vertical ? this._cross : this._along) + this._pivotX * size * (1 - this._tSx);
        const y = (this._cfg.vertical ? this._along : this._cross) + this._pivotY * size * (1 - this._tSy);
        image.set_translation((Math.round(x) - x) / this._tSx, (Math.round(y) - y) / this._tSy, 0);
        image.set_scale(1 / this._tSx, 1 / this._tSy);
    }

    settleIcon() {
        if (this._aligned) return;
        this._aligned = true;
        const size = Math.max(1, Math.round(this._iconSize * this._tSx));
        if (size !== this._imageSize) this._sizeIcon(size);
        else this._alignImage();
    }

    updateEntry(entry, cfg) {
        this.entry = entry;
        this._cfg = cfg;

        if (!sameIcon(this._icon.gicon, entry.gicon))
            this._icon.gicon = entry.gicon;

        const uri = entry.stackIcon ? entry.uri : null;
        if (uri !== this._stackBuiltUri) {
            this._clearStackPreview();
            if (uri) this.refreshStackPreview();
        }

        this._updateIndicators();
        this._updateBadge();
        this._updateAccessibleName();
    }

    async refreshStackPreview(cfgOverride = null) {
        if (cfgOverride) this._cfg = cfgOverride;
        const { stackIcon, uri } = this.entry;
        if (!stackIcon || !uri) return;
        this._stackCancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        this._stackCancellable = cancellable;
        this._stackBuiltUri = uri;
        try {
            const { files, error } = await enumerateRecent(Gio.File.new_for_uri(uri),
                cancellable, this._cfg.downloadsSort ?? 'newest', STACK_LAYERS.length);
            if (cancellable.is_cancelled() || !this.get_stage()) return;
            if (!error && files.length) this._renderStackPreview(files);
            else this._clearStackPreview(error ? null : uri);
        } catch (e) {
            if (!cancellable.is_cancelled()) logError(e, 'DockItem.refreshStackPreview');
        } finally {
            if (this._stackCancellable === cancellable)
                this._stackCancellable = null;
        }
    }

    _clearFadingStack() {
        const old = this._fadingStack;
        if (!old) return;
        this._fadingStack = null;
        old.remove_all_transitions();
        old.destroy();
    }

    _renderStackPreview(files) {
        const thumbs = files.map(thumbnailUriForFileInfo);
        const sig = files.map((f, i) => f.get_name() + '\0' + (thumbs[i] ?? '')).join('\0');
        if (sig === this._stackSig && this._stackBox) return;
        this._stackSig = sig;

        // Keep at most one outgoing deck during bursts of changes.
        this._clearFadingStack();
        const animate = this._stackBox && this.mapped && animationsEnabled();
        if (animate) {
            const old = this._stackBox;
            this._fadingStack = old;
            this._stackBox = null;
            old.ease({
                opacity: 0,
                duration: 135,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => this._clearFadingStack(),
            });
        } else {
            this._stackBox?.destroy_all_children();
        }

        if (!this._stackBox) {
            this._stackBox = new St.Widget({
                style_class: 'aqua-stack-icon',
                reactive: false,
                clip_to_allocation: false,
                layout_manager: new Clutter.FixedLayout(),
            });
            this._visual.insert_child_above(this._stackBox, this._fadingStack ?? this._icon);
        }

        // Draw back-to-front so the newest file sits crisp in front
        const cards = [];
        for (let i = files.length - 1; i >= 0; i--) {
            const slot = STACK_LAYERS[STACK_LAYERS.length - 1 - i];
            const card = thumbs[i]
                ? new St.Widget({ style_class: 'aqua-stack-photo-card' })
                : createIcon({ gicon: iconForFileInfo(files[i]), style_class: 'aqua-stack-file-icon' });
            card._thumbUri = thumbs[i];
            card._slot = slot;
            card.opacity = slot.opacity;
            this._stackBox.add_child(card);
            cards.push(card);
        }

        this._icon.hide();
        this._syncPress(true);
        this._sizeIcon(this._imageSize);

        if (animate && cards.length > 0) {
            const dropPx = Math.round(this._iconSize * 0.16);
            for (let k = 0; k < cards.length; k++) {
                const card = cards[k];
                const isFront = k === cards.length - 1;
                const targetOp = card._slot?.opacity ?? 255;
                card.opacity = 0;
                card.translation_y = isFront ? -dropPx : Math.round(dropPx * 0.42);
                card.ease({
                    opacity: targetOp,
                    translation_y: 0,
                    duration: isFront ? 210 : 170,
                    delay: isFront ? 0 : k * 10,
                    mode: isFront ? Clutter.AnimationMode.EASE_OUT_QUINT : Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            }
        }
    }

    _layoutStackChildren() {
        if (!this._stackBox) return;
        const rs = this._imageSize;
        this._stackBox.set_size(rs, rs);

        for (const card of this._stackBox.get_children()) {
            const slot = card._slot;
            if (!slot) continue;
            let sz = Math.max(1, Math.round(rs * slot.scale));
            if (card._thumbUri) {
                // Match the visible body of a folder icon within its padded canvas.
                sz = Math.max(1, Math.round(sz * 0.84));
                const r = Math.max(6, Math.round(sz * 0.16));
                const bw = Math.max(1, Math.round(rs / 48));
                card.set_style(
                    `background-image: url("${card._thumbUri}"); ` +
                    `background-size: cover; border-radius: ${r}px; border-width: ${bw}px;`
                );
            } else {
                card.icon_size = sz;
            }
            card.set_size(sz, sz);
            card.set_pivot_point(0.5, 0.5);
            card.rotation_angle_z = slot.rot;
            card.set_position(
                Math.round((rs - sz) * 0.5 + rs * slot.dx),
                Math.round((rs - sz) * 0.5 + rs * slot.dy)
            );
        }
    }

    _clearStackPreview(uri = null) {
        this._stackCancellable?.cancel();
        this._stackCancellable = null;
        this._stackBuiltUri = uri;
        this._stackSig = '';
        this._clearFadingStack();
        if (this._stackBox) {
            this._stackBox.destroy();
            this._stackBox = null;
            this._sizeIcon(this._imageSize);
        }
        this._icon.show();
        this._syncPress(true);
    }

    // Update only changed channels to avoid redundant actor invalidations.
    applyTransform(scale, along, lift, bounce, bounceSx, bounceSy) {
        const sx = scale * bounceSx;
        const sy = scale * bounceSy;
        const cross = this._cfg.position === 'left' ? lift + bounce : -(lift + bounce);
        const resized = Math.abs(sx - this._tSx) > 1e-4 || Math.abs(sy - this._tSy) > 1e-4;
        const moved = Math.abs(along - this._along) > 1e-4;
        const lifted = Math.abs(cross - this._cross) > 1e-4;
        if (!resized && !moved && !lifted) return;

        const aligned = this._aligned;
        this._aligned = false;
        const peak = resized && scale * this._iconSize > this._imageSize + 1 && animationsEnabled()
            ? Math.round(this._iconSize * this._cfg.zoomMax) : this._imageSize;
        if (peak > this._imageSize) this._sizeIcon(peak);
        else if (aligned) this._alignImage();

        if (resized) {
            this._tSx = sx;
            this._tSy = sy;
            this._visual.set_scale(sx, sy);
        }
        if (moved) {
            this._along = along;
            if (this._cfg.vertical) this.translation_y = along;
            else this.translation_x = along;
        }
        if (lifted) {
            this._cross = cross;
            if (this._cfg.vertical) this._visual.translation_x = cross;
            else this._visual.translation_y = cross;
        }
    }

    _updateIndicators() {
        const entry = this.entry;
        const cfg = this._cfg;
        const running = Boolean(entry && entry.kind === 'app' && entry.running);

        if (!running) {
            if (!this._lastIndKey) return;
            this._lastIndKey = '';
            showMark(this._indicatorBox, false);
            return;
        }

        const winCount = cfg.showWindowCount ? Math.max(1, entry.windowCount || 1) : 1;
        const style = cfg.indicatorStyle || 'dot';
        const color = cfg.highContrast ? '#ffffff' : (cfg.indicatorColor || 'rgba(255,255,255,0.88)');
        const baseDotSize = cfg.indicatorSize ?? (this._geom?.dotSize ?? 4);
        const dockH = this._geom?.dockH ?? cfg.dockH ?? (this._iconSize + 18);
        const crossOff = this._geom?.iconCrossOffset ?? Math.round((dockH - this._iconSize) * 0.5);
        const key = `${style}|${winCount}|${baseDotSize}|${color}|${cfg.position}|${this._iconSize}|${dockH}|${crossOff}`;
        if (key === this._lastIndKey) return;
        if (!this._indicatorBox) {
            this._indicatorBox = new St.BoxLayout({style_class: 'aqua-indicator-box', visible: false});
            this._indicatorBox.set_pivot_point(0.5, 0.5);
            this.add_child(this._indicatorBox);
        }
        const entering = !this._lastIndKey;
        this._lastIndKey = key;

        const m = indicatorLayout(style, winCount, baseDotSize, this._iconSize - 6);
        const vert = cfg.vertical;
        this._indicatorBox.orientation = vert
            ? Clutter.Orientation.VERTICAL
            : Clutter.Orientation.HORIZONTAL;
        this._indicatorBox.get_layout_manager().set_spacing(m.gap);

        const glowCss = m.glow ? ` box-shadow: 0 0 ${Math.max(5, m.w + 3)}px ${color};` : '';
        const dotCss = `background-color: ${color}; border-radius: ${m.radius}px;${glowCss}`;

        const dots = this._indicatorBox.get_children();
        for (let i = m.count; i < dots.length; i++) dots[i].destroy();
        for (let i = 0; i < m.count; i++) {
            const dot = dots[i] ?? new St.Widget({style_class: 'aqua-dot'});
            dot.set_size(vert ? m.h : m.w, vert ? m.w : m.h);
            dot.set_style(dotCss);
            if (!dots[i]) this._indicatorBox.add_child(dot);
        }

        // Center the indicator inside the screen-facing pill margin.
        const totalAlong = m.count * m.w + (m.count - 1) * m.gap;
        const pillRimGap = 5;
        if (cfg.position === 'left') {
            // Pill starts at -crossOff relative to icon left; dot sits pillRimGap inside left rim
            const dx = -crossOff + pillRimGap;
            this._indicatorBox.set_position(Math.round(dx), Math.round((this._iconSize - totalAlong) * 0.5));
        } else if (cfg.position === 'right') {
            // Pill ends at (dockH - crossOff) relative to icon left; dot sits pillRimGap inside right rim
            const dx = (dockH - crossOff) - pillRimGap - m.h;
            this._indicatorBox.set_position(Math.round(dx), Math.round((this._iconSize - totalAlong) * 0.5));
        } else {
            // Pill bottom is at (dockH - crossOff) relative to icon top; dot sits pillRimGap inside bottom rim
            const dy = (dockH - crossOff) - pillRimGap - m.h;
            this._indicatorBox.set_position(Math.round((this._iconSize - totalAlong) * 0.5), Math.round(dy));
        }
        if (entering) showMark(this._indicatorBox, true);
    }

    _updateBadge() {
        const count = this.entry?.badgeCount ?? 0;
        const cfg = this._cfg;
        if (!cfg?.showBadges || count <= 0) {
            if (this._lastBadgeKey) showMark(this._badge, false);
            this._lastBadgeKey = '';
            return;
        }

        const text = count > 99 ? '99+' : String(count);
        const bg = cfg.highContrast ? '#e01b24' : (cfg.badgeColor || 'rgba(255,59,48,1.0)');
        const fg = cfg.highContrast ? '#ffffff' : (cfg.badgeTextColor || '#ffffff');
        const minH = Math.max(16, Math.round(this._iconSize * (50 / 128)));
        const fontPx = Math.max(10, Math.round(minH * 0.56 * Math.min(1.25, cfg.interfaceTextScale ?? 1)));
        const key = `${text}|${bg}|${fg}|${fontPx}|${minH}|${this._iconSize}`;
        if (key === this._lastBadgeKey) return;
        const entering = !this._lastBadgeKey;
        const changed = this._badgeLabel && text !== this._badgeLabel.text;
        this._lastBadgeKey = key;

        if (!this._badge) {
            this._badgeLabel = new St.Label({
                style_class: 'aqua-badge-label',
                reactive: false,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._badge = new St.Bin({
                style_class: 'aqua-badge',
                visible: false,
                reactive: false,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                child: this._badgeLabel,
            });
            this._badge.set_pivot_point(1, 0);
            this._badgeLabel.set_pivot_point(0.5, 0.5);
            this._visual.add_child(this._badge);
        }

        const singleChar = text.length === 1;
        this._badgeLabel.text = text;
        this._badgeLabel.set_style(`color: ${fg}; font-size: ${fontPx}px;`);
        this._badge.set_style(
            `background-color: ${bg}; min-width: ${minH}px; height: ${minH}px; ` +
            `border-radius: ${Math.ceil(minH * 0.5)}px; ` +
            `padding: ${singleChar ? '0px' : '0px 6px'};`
        );
        this._badge.set_size(-1, -1);
        const [, natW] = this._badge.get_preferred_width(-1);
        const w = singleChar ? minH : Math.max(minH, Math.ceil(natW));
        this._badge.set_size(w, minH);
        this._badge.set_position(
            Math.round(this._iconSize * 1.01 - w),
            Math.round(-this._iconSize * 0.02)
        );
        if (entering) showMark(this._badge, true);
        else if (changed && this._badge.mapped && animationsEnabled() && !this._badgeLabel.get_transition('scale-x')) {
            this._badgeLabel.set_scale(0.9, 0.9);
            this._badgeLabel.ease({scale_x: 1, scale_y: 1, duration: 130, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
        }
    }

    _updateAccessibleName() {
        const entry = this.entry;
        if (!entry) return;
        if (!this._cfg?.announceItemStatus || entry.kind !== 'app') {
            this.accessible_name = entry.name ?? '';
            return;
        }
        const parts = [entry.name ?? ''];
        if (entry.running) {
            const w = Math.max(1, entry.windowCount || 1);
            parts.push(format(ngettext('%d open window', '%d open windows', w), w));
        }
        if (entry.badgeCount > 0) {
            parts.push(format(
                ngettext('%d notification', '%d notifications', entry.badgeCount),
                entry.badgeCount
            ));
        }
        this.accessible_name = parts.join(', ');
    }

    stopAllAnimations() {
        this._syncPress(true);
        try { this.remove_all_transitions(); } catch {}
        this.opacity = this._dragging ? 0 : 255;
        this._visual?.remove_all_transitions();
        this.set_scale(1, 1);
        showMark(this._indicatorBox, Boolean(this._lastIndKey), false);
        showMark(this._badge, Boolean(this._lastBadgeKey), false);
        this._badgeLabel?.remove_all_transitions();
        this._badgeLabel?.set_scale(1, 1);
        if (this._stackBox) {
            for (const c of this._stackBox.get_children()) {
                try {
                    c.remove_all_transitions();
                    c.translation_y = 0;
                    c.opacity = c._slot?.opacity ?? 255;
                } catch {}
            }
        }
        this._clearFadingStack();
    }

    destroy() {
        this.stopAllAnimations();
        this._stackCancellable?.cancel();
        this._stackCancellable = null;
        super.destroy();
    }
});
