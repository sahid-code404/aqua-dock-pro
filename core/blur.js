import { applyAlpha, syncMotionStyle } from './utils.js';

// Blur My Shell discovers these classes in the Shell UI group.
export const BMS_OPT_IN = 'bms-popup-blur-target';
export const BMS_INSTANT = 'bms-redraw-blur-instant';
export const BMS_OPT_OUT = 'bms-popup-blur-skip';

export function setGlassBlur(actor, enabled, instant = true) {
    if (!actor || typeof actor.add_style_class_name !== 'function') return;
    if (enabled) {
        actor.remove_style_class_name(BMS_OPT_OUT);
        actor.add_style_class_name(BMS_OPT_IN);
        if (instant) actor.add_style_class_name(BMS_INSTANT);
        else actor.remove_style_class_name(BMS_INSTANT);
    } else {
        actor.remove_style_class_name(BMS_OPT_IN);
        actor.remove_style_class_name(BMS_INSTANT);
        actor.add_style_class_name(BMS_OPT_OUT);
    }
}

export function setPopupMenuBlur(menuActor, enabled) {
    if (!menuActor || typeof menuActor.add_style_class_name !== 'function') return;
    if (enabled) {
        menuActor.remove_style_class_name(BMS_OPT_OUT);
        menuActor.add_style_class_name(BMS_INSTANT);
    } else {
        menuActor.remove_style_class_name(BMS_INSTANT);
        menuActor.add_style_class_name(BMS_OPT_OUT);
    }
}

export function clearGlassBlur(actor) {
    if (!actor || typeof actor.remove_style_class_name !== 'function') return;
    actor.remove_style_class_name(BMS_OPT_IN);
    actor.remove_style_class_name(BMS_INSTANT);
    actor.remove_style_class_name(BMS_OPT_OUT);
}

export function actorGlassMode(actor) {
    if (!actor || typeof actor.has_style_class_name !== 'function') return 'none';
    if (actor.has_style_class_name('bms-popup-liquid-glass')) return 'liquid';
    if (actor.has_style_class_name('bms-popup-blurred')) return 'blur';
    return 'none';
}

// Retain one style listener per actor as settings or the blur pipeline change.
export function bindGlassStyle(actor, buildStyle) {
    if (!actor) return;
    actor._aquaGlassBuilder = buildStyle;

    const apply = () => {
        const mode = actorGlassMode(actor);
        actor._aquaLastGlassMode = mode;
        const css = actor._aquaGlassBuilder?.(mode !== 'none', mode) ?? '';
        if (css !== actor._aquaLastGlassCss) {
            actor._aquaLastGlassCss = css;
            actor.set_style(css);
        }
    };

    if (!actor._aquaGlassBound) {
        actor._aquaGlassBound = true;
        actor.connect('style-changed', () => {
            const mode = actorGlassMode(actor);
            if (mode !== actor._aquaLastGlassMode)
                apply();
        });
    }
    apply();
}

// Use a distinct row class to keep the Shell accent under BMS menu themes.
export function styleAquaMenuItems(menu) {
    if (!menu || typeof menu._getMenuItems !== 'function') return;
    for (const item of menu._getMenuItems()) {
        if (item?.has_style_class_name?.('popup-menu-item') &&
            !item.has_style_class_name('popup-separator-menu-item')) {
            item.remove_style_class_name('popup-menu-item');
            item.add_style_class_name('aqua-menu-item');
        }
        if (item?.menu) styleAquaMenuItems(item.menu);
    }
}

export function buildSurfaceStyle(mode, {
    highContrast = false,
    blurOn = false,
    color = 'rgb(38,38,44)',
    opacity = 0.20,
    radius = 16,
    borderColor = 'rgba(255,255,255,0.18)',
    borderWidth = 1,
    textColor = '',
    extraCss = '',
} = {}) {
    const r = Math.max(0, Math.round(radius));
    const textPart = textColor ? ` color: ${highContrast ? '#ffffff' : textColor};` : '';
    const extraPart = extraCss ? ` ${extraCss}` : '';

    if (highContrast) {
        const bw = Math.max(2, Math.round(borderWidth));
        return `border-radius: ${r}px; background-color: rgba(10,10,14,0.96); ` +
            `border: ${bw}px solid #ffffff; box-shadow: none;${textPart}${extraPart}`;
    }

    const alpha = Math.max(0, Math.min(1, Number(opacity) || 0));
    const bg = alpha <= 0.004 ? 'transparent' : applyAlpha(color, alpha);
    const bw = Math.max(0, Math.round(borderWidth));
    // Liquid Glass supplies its own rim. Keep deliberate thick borders.
    const minWidth = blurOn && mode === 'liquid' ? 2 : 1;
    const border = bw >= minWidth ? `${bw}px solid ${borderColor}` : 'none';
    const shadow = mode === 'none' && alpha > 0.004 ? '0 2px 6px rgba(0,0,0,0.16)' : 'none';
    return `border-radius: ${r}px; background-color: ${bg}; ` +
        `border: ${border}; box-shadow: ${shadow};${textPart}${extraPart}`;
}

export function styleMenuSurface(menu, cfg) {
    if (!menu || !cfg) return;
    const blur = surfaceBlurFlags(cfg).menu;
    syncMotionStyle(menu.actor);
    setPopupMenuBlur(menu.actor, blur);
    if (!menu.box) return;
    if (blur) menu.box.add_style_class_name(BMS_INSTANT);
    else menu.box.remove_style_class_name(BMS_INSTANT);

    const scale = cfg.interfaceTextScale ?? 1;
    const fontCss = scale > 1.01 ? `font-size: ${scale.toFixed(2)}em;` : '';
    bindGlassStyle(menu.box, (_blurred, mode) => buildSurfaceStyle(mode, {
        highContrast: cfg.highContrast,
        blurOn: blur,
        color: cfg.menuBgColor,
        opacity: cfg.menuBgOpacity,
        radius: cfg.menuRadius,
        borderColor: cfg.menuBorderColor,
        borderWidth: cfg.menuBorderWidth,
        textColor: cfg.menuTextColor,
        extraCss: fontCss,
    }));
}

export function surfaceBlurFlags(cfg) {
    const master = Boolean(cfg?.blurEffect) && !cfg?.highContrast;
    const menu = master && cfg?.menuBlurEffect !== false;
    const tooltip = master && (cfg?.tooltipUseMenuTheme
        ? cfg?.menuBlurEffect !== false
        : cfg?.tooltipBlurEffect !== false);
    const preview = master && cfg?.previewBlurEffect !== false;
    const stack = master && cfg?.downloadsBlurEffect !== false;
    const launcher = master && cfg?.launcherBlurEffect !== false;
    return {
        dock: master,
        menu,
        tooltip,
        preview,
        stack,
        launcher,
    };
}
