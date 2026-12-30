// Async GIO file enumeration, Downloads & Trash directory monitors,
// folder metadata resolver, and bounded GIcon LRU caches.
// Uses only Gio/GLib (zero Shell/St imports) for clean modularity and GJS testing.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const MAX_ICON_CACHE = 128;
const LISTING_CACHE_CAP = 16;
const LISTING_TTL_US = 300 * 1000 * 1000; // 5 min TTL (invalidated live by FileMonitor)
const LOC_CACHE_CAP = 64;
const LOC_TTL_US = 60 * 1000 * 1000;
const LOC_FAIL_TTL_US = 15 * 1000 * 1000;

const ATTRS_HEAVY =
    'standard::name,standard::display-name,standard::icon,standard::type,' +
    'standard::size,thumbnail::path';
const ATTRS_SCAN_NEWEST = 'standard::name,standard::type,time::modified';
const ATTRS_SCAN_NAME = 'standard::name,standard::display-name,standard::type';
const ATTRS_SCAN_TYPE = 'standard::name,standard::type,standard::content-type';

const themedIconCache = new Map();
const fileIconCache = new Map();
const listingCache = new Map();
const inFlightListings = new Set();

function lruGet(map, key) {
    const val = map.get(key);
    if (val === undefined) return undefined;
    map.delete(key);
    map.set(key, val);
    return val;
}

function lruSet(map, key, value, cap) {
    if (map.has(key)) map.delete(key);
    else if (map.size >= cap) map.delete(map.keys().next().value);
    map.set(key, value);
}

export function getCachedThemedIcon(name, useFallbacks = true) {
    const key = `${useFallbacks ? 'f:' : 'n:'}${name}`;
    let icon = lruGet(themedIconCache, key);
    if (!icon) {
        icon = useFallbacks
            ? Gio.ThemedIcon.new_with_default_fallbacks(name)
            : new Gio.ThemedIcon({ name });
        lruSet(themedIconCache, key, icon, MAX_ICON_CACHE);
    }
    return icon;
}

export function getCachedFileIcon(pathOrUri) {
    let icon = lruGet(fileIconCache, pathOrUri);
    if (!icon) {
        const file = pathOrUri.includes('://')
            ? Gio.File.new_for_uri(pathOrUri)
            : Gio.File.new_for_path(pathOrUri);
        icon = new Gio.FileIcon({ file });
        lruSet(fileIconCache, pathOrUri, icon, MAX_ICON_CACHE);
    }
    return icon;
}

export function thumbnailPathForFileInfo(info) {
    if (!info) return null;
    try {
        const thumb = info.get_attribute_byte_string('thumbnail::path');
        if (thumb) return thumb;
    } catch {}
    return null;
}

export function thumbnailUriForFileInfo(info) {
    const path = thumbnailPathForFileInfo(info);
    return path ? Gio.File.new_for_path(path).get_uri().replace(/"/g, '%22') : null;
}

export function iconForFileInfo(info) {
    if (!info) return getCachedThemedIcon('text-x-generic');
    const thumb = thumbnailPathForFileInfo(info);
    if (thumb) return getCachedFileIcon(thumb);
    return info.get_icon?.() ?? getCachedThemedIcon('text-x-generic');
}

export function clearFileCaches() {
    for (const scan of inFlightListings) scan.cancellable.cancel();
    inFlightListings.clear();
    themedIconCache.clear();
    fileIconCache.clear();
    listingCache.clear();
}

export function invalidateFolderCache(folderUri = null) {
    for (const [key, entry] of listingCache) {
        if (!folderUri || entry.uri === folderUri) listingCache.delete(key);
    }
    // Existing readers may finish. A newer request must not reuse their result.
    for (const scan of inFlightListings) {
        if (!folderUri || scan.uri === folderUri) scan.stale = true;
    }
}

export function downloadsDir() {
    const dir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD);
    return Gio.File.new_for_path(dir || GLib.build_filenamev([GLib.get_home_dir(), 'Downloads']));
}

export function downloadsUri() {
    return downloadsDir().get_uri();
}

// Wrap these calls locally without changing GIO prototypes in the Shell process.
function gioAsync(start, finish) {
    return new Promise((resolve, reject) => {
        start((source, result) => {
            try { resolve(finish.call(source, result)); }
            catch (error) { reject(error); }
        });
    });
}

function openDirectory(folder, attrs, cancellable) {
    return gioAsync(done => folder.enumerate_children_async(
        attrs, Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable, done
    ), folder.enumerate_children_finish);
}

function readBatch(enumerator, size, cancellable) {
    return gioAsync(done => enumerator.next_files_async(
        size, GLib.PRIORITY_DEFAULT, cancellable, done
    ), enumerator.next_files_finish);
}

async function trashHasFiles(folder, cancellable) {
    const enumerator = await openDirectory(folder, 'standard::name', cancellable);
    try {
        return (await readBatch(enumerator, 1, cancellable)).length > 0;
    } finally {
        enumerator.close_async(GLib.PRIORITY_DEFAULT, null, null);
    }
}

/**
 * Empty Trash asynchronously via `gio trash --empty` with cancellation support.
 * Callback is always invoked asynchronously so callers never suffer sync re-entrancy.
 */
export function emptyTrash(onDone) {
    const cancellable = new Gio.Cancellable();
    try {
        const proc = Gio.Subprocess.new(
            ['gio', 'trash', '--empty'],
            Gio.SubprocessFlags.STDERR_SILENCE
        );
        const cancelId = cancellable.connect(() => {
            try { proc.force_exit(); } catch {}
        });
        proc.wait_check_async(cancellable, (p, res) => {
            cancellable.disconnect(cancelId);
            if (cancellable.is_cancelled()) {
                onDone?.({ ok: false, cancelled: true, error: null });
                return;
            }
            try {
                p.wait_check_finish(res);
                onDone?.({ ok: true, cancelled: false, error: null });
            } catch (error) {
                onDone?.({ ok: false, cancelled: false, error });
            }
        });
    } catch (error) {
        Promise.resolve().then(() => onDone?.({ ok: false, cancelled: cancellable.is_cancelled(), error }));
    }
    return cancellable;
}

export function trashFileAsync(file, cancellable = null) {
    return gioAsync(done => file.trash_async(GLib.PRIORITY_DEFAULT, cancellable, done),
        file.trash_finish);
}

// Keep only the requested prefix in sorted order. Most files fall after the
// current cutoff and cost a single comparison. Upper-bound insertion keeps ties stable.
function insertCandidate(items, item, compare, limit) {
    if (items.length === limit && compare(item, items[limit - 1]) >= 0) return;
    let lo = 0;
    let hi = items.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (compare(item, items[mid]) < 0) hi = mid;
        else lo = mid + 1;
    }
    items.splice(lo, 0, item);
    if (items.length > limit) items.pop();
}

async function fileDetails(folder, candidate, cancellable) {
    try {
        const file = folder.get_child(candidate.name);
        return await gioAsync(done => file.query_info_async(
            ATTRS_HEAVY, Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable, done
        ), file.query_info_finish);
    } catch {
        return candidate.info;
    }
}

async function runEnumerate(folder, scan, sort) {
    const { cancellable } = scan;
    const byName = sort === 'name';
    const byType = sort === 'type';
    const attrs = byName ? ATTRS_SCAN_NAME : byType ? ATTRS_SCAN_TYPE : ATTRS_SCAN_NEWEST;
    const collate = byName || byType ? new Intl.Collator().compare : null;
    const compare = byName ? (a, b) => collate(a.rank, b.rank)
        : byType ? (a, b) => collate(a.rank, b.rank) || collate(a.name, b.name)
            : (a, b) => b.rank - a.rank;

    let total = 0;
    const items = [];
    const enumerator = await openDirectory(folder, attrs, cancellable);
    try {
        while (true) {
            const batch = await readBatch(enumerator, 256, cancellable);
            scan.started = true;
            if (!batch?.length) break;
            for (const info of batch) {
                const name = info.get_name();
                if (!name || name.startsWith('.')) continue;
                total++;
                const rank = byName ? info.get_display_name() ?? name
                    : byType ? info.get_content_type() ?? ''
                        : info.get_attribute_uint64('time::modified');
                insertCandidate(items, { name, rank, info }, compare, scan.limit);
            }
        }
    } finally {
        enumerator.close_async(GLib.PRIORITY_DEFAULT, null, null);
    }

    const files = await Promise.all(items.map(item => fileDetails(folder, item, cancellable)));
    if (cancellable.is_cancelled()) throw new Error('Cancelled');
    return { files, total, error: null };
}

function limitListing(result, limit) {
    return result.files.length <= limit ? result : { ...result, files: result.files.slice(0, limit) };
}

export async function enumerateRecent(folder, cancellable = null, sort = 'newest', limit = 11) {
    const cancelled = () => ({ files: [], total: 0, error: new Error('Cancelled') });
    if (cancellable?.is_cancelled()) return cancelled();
    limit = Math.max(1, Math.min(64, Math.trunc(limit) || 11));
    const uri = folder.get_uri();
    const key = `${uri}|${sort}`;
    const cached = lruGet(listingCache, key);
    if (cached && GLib.get_monotonic_time() - cached.at < LISTING_TTL_US &&
        (cached.limit >= limit || cached.result.total <= cached.limit))
        return limitListing(cached.result, limit);

    // The dock icon and open stack often refresh together. Increase the shared
    // limit until the first batch, then only join scans that can serve the request.
    let scan;
    for (const pending of inFlightListings) {
        if (pending.key !== key || pending.stale || pending.cancellable.is_cancelled()) continue;
        if (pending.started && pending.limit < limit) continue;
        scan = pending;
        scan.limit = Math.max(scan.limit, limit);
        break;
    }
    if (!scan) {
        scan = { key, uri, limit, readers: 0, cancellable: new Gio.Cancellable() };
        inFlightListings.add(scan);
        scan.promise = runEnumerate(folder, scan, sort).then(result => {
            const prior = listingCache.get(key);
            const at = GLib.get_monotonic_time();
            if (!scan.stale && !scan.cancellable.is_cancelled() &&
                (!prior || prior.limit <= scan.limit || at - prior.at >= LISTING_TTL_US))
                lruSet(listingCache, key, { uri, at, limit: scan.limit, result }, LISTING_CACHE_CAP);
            return result;
        }).finally(() => inFlightListings.delete(scan));
    }

    scan.readers++;
    const cancelId = cancellable?.connect(() => {
        if (--scan.readers === 0) scan.cancellable.cancel();
    });
    try {
        const result = await scan.promise;
        return cancellable?.is_cancelled() ? cancelled() : limitListing(result, limit);
    } catch (error) {
        return { files: [], total: 0, error };
    } finally {
        if (cancelId) cancellable.disconnect(cancelId);
    }
}

// Bound refresh work during long copies without repeatedly recreating a timer.
class DirectoryWatcher {
    constructor(folder, delay, flags = Gio.FileMonitorFlags.NONE) {
        this._flags = flags;
        this._folder = folder;
        this._delay = delay;
        this._retryDelay = 5;
        this._retryId = 0;
        this._refreshId = 0;
        this._start();
    }

    _start() {
        try {
            this._monitor = this._folder.monitor_directory(this._flags, null);
            this._sigId = this._monitor.connect('changed', (_monitor, file, other, event) =>
                this._changed(file, other, event));
            this._retryDelay = 5;
        } catch {
            this._retryId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, this._retryDelay, () => {
                this._retryId = 0;
                this._start();
                if (this._monitor) this.refresh();
                return GLib.SOURCE_REMOVE;
            });
            this._retryDelay = Math.min(300, this._retryDelay * 2);
        }
    }

    _changed() {
        if (this._refreshId) return;
        this._refreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._delay, () => {
            this._refreshId = 0;
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        if (this._retryId) GLib.source_remove(this._retryId);
        if (this._refreshId) GLib.source_remove(this._refreshId);
        this._retryId = this._refreshId = 0;
        if (this._sigId) this._monitor.disconnect(this._sigId);
        this._sigId = 0;
        this._monitor?.cancel();
        this._monitor = null;
        this._folder = null;
    }
}

function isDownload(file) {
    const name = file?.get_basename();
    return name && !name.startsWith('.') && !/\.(part|crdownload|tmp)$/.test(name);
}

export class DownloadsWatcher extends DirectoryWatcher {
    constructor(onArrival, onChanged) {
        super(downloadsDir(), 120, Gio.FileMonitorFlags.WATCH_MOVES);
        this._uri = this._folder.get_uri();
        this._onArrival = onArrival;
        this._onChanged = onChanged;
        this._arrival = null;
    }

    _changed(file, other, event) {
        const events = Gio.FileMonitorEvent;
        const renamed = event === events.RENAMED;
        const incoming = renamed || event === events.CREATED || event === events.MOVED_IN;
        if (!incoming && event !== events.DELETED && event !== events.MOVED_OUT &&
            event !== events.CHANGES_DONE_HINT) return;
        const target = renamed ? other : file;
        const visible = isDownload(target);
        if (!visible && !(renamed && isDownload(file))) return;
        if (incoming && visible) this._arrival = target;
        else if (event !== events.CHANGES_DONE_HINT && this._arrival && file?.equal(this._arrival))
            this._arrival = null;
        invalidateFolderCache(this._uri);
        super._changed();
    }

    refresh() {
        const arrival = this._arrival;
        this._arrival = null;
        if (arrival) this._onArrival?.(arrival);
        this._onChanged?.();
    }

    destroy() {
        super.destroy();
        this._arrival = null;
        this._onArrival = null;
        this._onChanged = null;
    }
}

export class TrashMonitor extends DirectoryWatcher {
    constructor(onChange) {
        super(Gio.File.new_for_uri('trash:///'), 200);
        this._onChange = onChange;
        this._isFull = null;
        this._cancellable = null;
        this.refresh();
    }

    get isFull() { return this._isFull === true; }

    async refresh() {
        if (!this._folder) return;
        this._cancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        let full;
        try { full = await trashHasFiles(this._folder, cancellable); }
        catch { return; }
        if (cancellable.is_cancelled()) return;
        const previous = this._isFull;
        this._isFull = full;
        if (previous !== full) this._onChange?.(full, previous === false && full);
    }

    destroy() {
        this._cancellable?.cancel();
        this._cancellable = null;
        this._onChange = null;
        super.destroy();
    }
}

/**
 * Async folder/file display name & custom metadata icon resolver with bounded LRU.
 */
export class LocationResolver {
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._cache = new Map();
        this._failures = new Map();
        this._inFlight = new Set();
        this._cancellable = new Gio.Cancellable();
    }

    peek(uri) {
        if (!uri) return null;
        const now = GLib.get_monotonic_time();
        const cached = lruGet(this._cache, uri);
        if (cached && (now - cached.at) < LOC_TTL_US) return cached;

        const failedAt = this._failures.get(uri);
        if (failedAt && (now - failedAt) < LOC_FAIL_TTL_US) return cached ?? null;

        this._query(uri);
        return cached ?? null;
    }

    async _query(uri) {
        if (this._cancellable.is_cancelled() || this._inFlight.has(uri)) return;
        this._inFlight.add(uri);
        try {
            const file = Gio.File.new_for_uri(uri);
            const info = await gioAsync(done => file.query_info_async(
                'standard::display-name,standard::icon,metadata::custom-icon,metadata::custom-icon-name',
                Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW, this._cancellable, done
            ), file.query_info_finish);
            if (this._cancellable.is_cancelled()) return;
            const customUri = info.get_attribute_string('metadata::custom-icon');
            const customName = info.get_attribute_string('metadata::custom-icon-name');
            const gicon = customUri ? getCachedFileIcon(customUri)
                : customName ? getCachedThemedIcon(customName) : info.get_icon();
            lruSet(this._cache, uri, {
                name: info.get_display_name() || file.get_basename() || uri,
                gicon,
                at: GLib.get_monotonic_time(),
            }, LOC_CACHE_CAP);
            this._failures.delete(uri);
        } catch {
            if (!this._cancellable.is_cancelled())
                lruSet(this._failures, uri, GLib.get_monotonic_time(), LOC_CACHE_CAP);
            return;
        } finally {
            this._inFlight.delete(uri);
        }
        this._onChanged?.();
    }

    destroy() {
        this._cancellable.cancel();
        this._cache.clear();
        this._failures.clear();
        this._inFlight.clear();
        this._onChanged = null;
    }
}
