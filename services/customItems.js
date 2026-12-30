// Pure validator, parser, and serializer for `custom-dock-items`.
// Zero GI/Shell dependencies — shared by both Shell runtime and GTK4 Preferences.

export const MAX_CUSTOM_ITEMS = 32;

const ALLOWED_TYPES = new Set(['folder', 'file', 'url', 'separator', 'spacer']);
const URL_SCHEMES = new Set(['http', 'https']);
const FILE_SCHEMES = new Set(['file', 'sftp', 'smb', 'dav', 'davs', 'ftp', 'mtp', 'afc', 'gphoto2']);

function sanitize(str, maxLen) {
    if (typeof str !== 'string') return '';
    return str.replace(/[\r\n\0]+/g, ' ').trim().slice(0, maxLen);
}

export function isValidCustomUri(type, uri) {
    if (!uri) return false;
    const match = uri.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
    if (!match) return false;
    const scheme = match[1].toLowerCase();
    if (type === 'url') return URL_SCHEMES.has(scheme);
    return FILE_SCHEMES.has(scheme);
}

function normalizeCustomItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const type = sanitize(raw.type, 20).toLowerCase();
    if (!ALLOWED_TYPES.has(type)) return null;

    const id = sanitize(raw.id, 80);
    if (!id) return null;

    if (type === 'separator' || type === 'spacer')
        return { id, type };

    const uri = sanitize(raw.uri, 4096);
    if (!isValidCustomUri(type, uri)) return null;

    const name = sanitize(raw.name, 160);
    return { id, type, uri, name };
}

export function parseCustomItems(records) {
    if (!Array.isArray(records) || records.length === 0) return [];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < records.length && out.length < MAX_CUSTOM_ITEMS; i++) {
        let obj = records[i];
        if (typeof obj === 'string') {
            try { obj = JSON.parse(obj); } catch { continue; }
        }
        const item = normalizeCustomItem(obj);
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
    }
    return out;
}

export function serializeCustomItems(items) {
    return parseCustomItems(items).map(item => JSON.stringify(item));
}
