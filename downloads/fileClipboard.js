// Narrow, user-triggered clipboard helper for folder-stack Copy actions.
// Writes standard RFC 2483 `text/uri-list` bytes via St.Clipboard.set_content().

import GLib from 'gi://GLib';
import St from 'gi://St';

export function buildFileUriListPayload(uris) {
    if (!Array.isArray(uris) || uris.length === 0) return '';
    const safe = [];
    for (const raw of uris) {
        if (typeof raw !== 'string') continue;
        const uri = raw.trim();
        if (!uri || /[\r\n\0]/.test(uri)) continue;
        safe.push(uri);
    }
    return safe.length > 0 ? `${safe.join('\r\n')}\r\n` : '';
}

export function copyFileToClipboard(file) {
    const uri = file?.get_uri?.();
    const payload = buildFileUriListPayload(uri ? [uri] : []);
    if (!payload) return false;
    const bytes = new GLib.Bytes(new TextEncoder().encode(payload));
    St.Clipboard.get_default().set_content(
        St.ClipboardType.CLIPBOARD,
        'text/uri-list',
        bytes
    );
    return true;
}
