// Localization helpers supporting both Shell runtime and GTK4 preferences.

import GLib from 'gi://GLib';

const DOMAIN = 'aqua-dock-pro';

let _gettext = msg => GLib.dgettext(DOMAIN, msg);
let _ngettext = (s, p, n) => GLib.dngettext(DOMAIN, s, p, n);

export function bindTranslations(gettextFn, ngettextFn) {
    _gettext = typeof gettextFn === 'function'
        ? gettextFn
        : msg => GLib.dgettext(DOMAIN, msg);
    _ngettext = typeof ngettextFn === 'function'
        ? ngettextFn
        : (s, p, n) => GLib.dngettext(DOMAIN, s, p, n);
}

export function resetTranslations() {
    _gettext = msg => GLib.dgettext(DOMAIN, msg);
    _ngettext = (s, p, n) => GLib.dngettext(DOMAIN, s, p, n);
}

export function _(message) {
    return _gettext(message);
}

export function ngettext(single, plural, count) {
    return _ngettext(single, plural, count);
}

/**
 * Format printf-style placeholders, supporting both sequential (%s, %d)
 * and POSIX positional (%1$s, %2$d) reordering for translations.
 */
export function format(template, ...values) {
    let seq = 0;
    return String(template).replace(/%(?:(\d+)\$)?([sd%])/g, (_match, pos, type) => {
        if (type === '%') return '%';
        const index = pos ? Number.parseInt(pos, 10) - 1 : seq++;
        const value = values[index];
        if (value === undefined || value === null) return '';
        return type === 'd' ? String(Math.trunc(Number(value) || 0)) : String(value);
    });
}
