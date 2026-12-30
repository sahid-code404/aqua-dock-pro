// Icons and drag feedback shared by the dock, launcher and folder views.
import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { bindGlassStyle, buildSurfaceStyle, setGlassBlur, surfaceBlurFlags } from '../core/blur.js';
import { animationsEnabled, clamp } from '../core/utils.js';

export const DRAG_THRESHOLD_PX = 9;

export function createIcon(params) {
    const icon = new St.Icon(params);
    // St can replace the texture after layout when a monitor scale changes.
    // Allocate the replacement before Clutter enumerates the new stage views.
    icon.connect_after('resource-scale-changed', allocateTexture);
    return icon;
}

function allocateTexture(icon) {
    const child = icon.get_first_child();
    if (icon.mapped && child && !child.has_allocation())
        icon.allocate(icon.get_allocation_box());
}

function finishPickup(icon, size) {
    icon.icon_size = size;
    icon.set_size(size, size);
    icon.set_scale(1, 1);
    icon.set_translation(0, 0, 0);
}

export function createDragFlyer(gicon, size, x, y, source) {
    const animate = animationsEnabled() && source;
    const initial = animate ? Math.max(size, Math.round(source.w)) : size;
    const icon = createIcon({gicon, icon_size: initial, width: initial, height: initial});
    const flyer = new St.Widget({
        width: size, height: size, layout_manager: new Clutter.FixedLayout(),
        translation_x: Math.round(x - size / 2), translation_y: Math.round(y - size / 2),
    });
    flyer.set_pivot_point(0.5, 0.5);
    flyer.add_child(icon);
    Main.uiGroup.add_child(flyer);
    if (animate) {
        // Pointer motion belongs to the parent. Ease only the grab offset on the image.
        icon.set_translation(source.x - flyer.translation_x, source.y - flyer.translation_y, 0);
        const ratio = size / initial;
        icon.ease({
            translation_x: 0, translation_y: 0, scale_x: ratio, scale_y: ratio,
            duration: 130, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => finishPickup(icon, size),
        });
    }
    return flyer;
}

export function settleDrag(drag) {
    if (!drag) return;
    const icon = drag.flyer.get_first_child();
    icon.remove_all_transitions();
    finishPickup(icon, drag.size);
    if (drag.badge) {
        drag.badge.remove_all_transitions();
        drag.badge.opacity = 255;
    }
}

function createBadge(drag, cfg) {
    const label = new St.Label({style_class: 'aqua-drag-badge-label'});
    const inner = new St.Bin({style_class: 'aqua-drag-badge-inner', child: label});
    const badge = new St.Bin({
        name: 'aquaDragBadge', style_class: 'aqua-drag-badge', visible: false, child: inner,
    });
    const menu = cfg.tooltipUseMenuTheme;
    const radius = menu ? cfg.menuRadius : cfg.tooltipRadius;
    const color = cfg.highContrast ? '#ffffff' : (menu ? cfg.menuTextColor : cfg.tooltipTextColor);
    const scale = cfg.interfaceTextScale ?? 1;
    label.set_style(`color: ${color};${scale > 1.01 ? ` font-size: ${(0.92 * scale).toFixed(2)}em;` : ''}`);
    inner.set_style(`border-radius: ${radius}px;`);
    if (cfg.highContrast) badge.add_style_class_name('aqua-high-contrast');
    const blurOn = surfaceBlurFlags(cfg).tooltip;
    setGlassBlur(badge, blurOn, true);
    bindGlassStyle(badge, (_blurred, mode) => buildSurfaceStyle(mode, {
        highContrast: cfg.highContrast, blurOn, radius,
        color: menu ? cfg.menuBgColor : cfg.tooltipBgColor,
        opacity: menu ? cfg.menuBgOpacity : cfg.tooltipBgOpacity,
        borderColor: menu ? cfg.menuBorderColor : cfg.tooltipBorderColor,
        borderWidth: menu ? cfg.menuBorderWidth : cfg.tooltipBorderWidth,
    }));
    Main.uiGroup.add_child(badge);
    drag.badge = badge;
    drag.badgeLabel = label;
}

export function showDragBadge(drag, text, x, y, cfg) {
    if (!text) {
        if (drag.badge?.visible) drag.badge.hide();
        return;
    }
    if (!drag.badge) createBadge(drag, cfg);
    const {badge, badgeLabel} = drag;
    if (!badge.visible) {
        badge.show();
        if (animationsEnabled()) {
            badge.opacity = 0;
            badge.ease({opacity: 255, duration: 85, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
        } else {
            badge.opacity = 255;
        }
    }
    if (badgeLabel.text !== text) {
        badgeLabel.text = text;
        [, drag.badgeWidth] = badge.get_preferred_width(-1);
        [, drag.badgeHeight] = badge.get_preferred_height(drag.badgeWidth);
    }
    const {badgeWidth: w, badgeHeight: h} = drag;
    const mon = Main.layoutManager.monitors.find(m => x >= m.x && x < m.x + m.width &&
        y >= m.y && y < m.y + m.height) ?? Main.layoutManager.primaryMonitor;
    const inset = mon === Main.layoutManager.primaryMonitor && Main.panel?.visible ? Main.panel.height : 0;
    badge.translation_x = clamp(Math.round(x - w / 2), mon.x + 8, mon.x + mon.width - w - 8);
    badge.translation_y = clamp(Math.round(y - drag.size / 2 - h - 5), mon.y + inset + 8, mon.y + mon.height - h - 8);
}
