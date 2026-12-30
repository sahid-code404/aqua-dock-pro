// Tests for services: customItems URI validation, RFC 2483 clipboard payload,
// async two-phase folder enumeration & TTL caching, mounted device classification,
// mount cancellation, i18n positional formatting, and BMS blur flags.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    BMS_INSTANT,
    BMS_OPT_IN,
    BMS_OPT_OUT,
    bindGlassStyle,
    buildSurfaceStyle,
    clearGlassBlur,
    setGlassBlur,
    surfaceBlurFlags,
} from '../core/blur.js';
import { format } from '../core/i18n.js';
import { buildFileUriListPayload } from '../downloads/fileClipboard.js';
import {
    MAX_CUSTOM_ITEMS,
    isValidCustomUri,
    parseCustomItems,
    serializeCustomItems,
} from '../services/customItems.js';
import {
    DownloadsWatcher,
    clearFileCaches,
    enumerateRecent,
    invalidateFolderCache,
    thumbnailUriForFileInfo,
} from '../services/fileService.js';
import {
    buildMountedDeviceEntries,
    cancelMountedDeviceOperations,
    ejectMountedDevice,
    unmountMountedDevice,
    stableDeviceId,
} from '../services/mountedDevices.js';

function assert(cond, msg) {
    if (!cond) throw new Error(`FAIL: ${msg}`);
}

// 1. POSIX positional i18n format
assert(format('Page %1$d of %2$d', 2, 5) === 'Page 2 of 5', 'positional %1$d %2$d');
assert(format('%2$s -> %1$s', 'A', 'B') === 'B -> A', 'reordered positional %2$s %1$s');
assert(format('Hello %s (%d%%)', 'World', 100) === 'Hello World (100%)', 'sequential + literal %%');

// 2. customItems URI scheme security & round-trip
assert(isValidCustomUri('url', 'https://gnome.org'), 'https valid');
assert(!isValidCustomUri('url', 'javascript:alert(1)'), 'javascript scheme rejected');
assert(!isValidCustomUri('url', 'file:///etc/passwd'), 'file scheme rejected for url type');
assert(isValidCustomUri('folder', 'file:///home/user/Docs'), 'file scheme valid for folder');
assert(!isValidCustomUri('folder', 'javascript:evil'), 'bad folder scheme rejected');

const rawItems = [
    JSON.stringify({ id: '1', type: 'folder', uri: 'file:///tmp', name: 'Tmp' }),
    JSON.stringify({ id: '1', type: 'folder', uri: 'file:///dup', name: 'Dup' }), // duplicate id dropped
    JSON.stringify({ id: '2', type: 'url', uri: 'javascript:bad', name: 'Bad' }), // bad scheme dropped
    JSON.stringify({ id: '3', type: 'url', uri: 'https://example.com', name: 'Web\nLine' }),
    JSON.stringify({ id: '4', type: 'separator' }),
    JSON.stringify({ id: '5', type: 'spacer' }),
    'not-valid-json',
];
const parsed = parseCustomItems(rawItems);
assert(parsed.length === 4, `expected 4 valid items, got ${parsed.length}`);
assert(parsed[1].name === 'Web Line', 'control characters sanitized');
assert(serializeCustomItems(parsed).length === 4, 'round-trip serialization');
assert(parseCustomItems(Array.from({ length: 50 }, (_, i) => ({ id: `id${i}`, type: 'spacer' }))).length === MAX_CUSTOM_ITEMS, 'max cap enforced');

// 3. RFC 2483 file clipboard URI list payload
assert(buildFileUriListPayload(['file:///a%20b', 'file:///c']) === 'file:///a%20b\r\nfile:///c\r\n', 'CRLF URI list');
assert(buildFileUriListPayload(['file:///ok', 'file:///bad\r\ninject']) === 'file:///ok\r\n', 'newline injection stripped');
assert(buildFileUriListPayload([]) === '', 'empty list returns empty string');

// 4. Blur My Shell opt-in contract & tooltipUseMenuTheme inheritance
{
    const classes = new Set();
    const mockActor = {
        add_style_class_name: c => classes.add(c),
        remove_style_class_name: c => classes.delete(c),
        has_style_class_name: c => classes.has(c),
    };
    setGlassBlur(mockActor, true, true);
    assert(classes.has(BMS_OPT_IN) && classes.has(BMS_INSTANT) && !classes.has(BMS_OPT_OUT), 'BMS opt-in + instant');
    setGlassBlur(mockActor, false, true);
    assert(!classes.has(BMS_OPT_IN) && !classes.has(BMS_INSTANT) && classes.has(BMS_OPT_OUT), 'BMS opt-out');
    clearGlassBlur(mockActor);
    assert(classes.size === 0, 'BMS classes fully cleared');

    const flags1 = surfaceBlurFlags({
        blurEffect: true, highContrast: false,
        menuBlurEffect: false, tooltipBlurEffect: true,
        tooltipUseMenuTheme: true, downloadsBlurEffect: true,
    });
    assert(flags1.dock === true && flags1.menu === false && flags1.tooltip === false && flags1.stack === true,
        'tooltip inherits menuBlurEffect when tooltipUseMenuTheme is true');

    const flags2 = surfaceBlurFlags({
        blurEffect: true, highContrast: true,
        menuBlurEffect: true, tooltipBlurEffect: true,
        tooltipUseMenuTheme: false, downloadsBlurEffect: true,
    });
    assert(!flags2.dock && !flags2.menu && !flags2.tooltip && !flags2.stack && !flags2.launcher,
        'highContrast disables all blur surfaces');

    // buildSurfaceStyle respects 0.00 transparent opacity and liquid glass borderlessness
    const sZero = buildSurfaceStyle('liquid', { blurOn: true, color: 'rgb(38,38,46)', opacity: 0.0, radius: 14, borderWidth: 1 });
    assert(sZero.includes('background-color: transparent;') && sZero.includes('border: none;'), 'zero opacity transparent liquid glass');
    const sCustom = buildSurfaceStyle('none', { blurOn: false, color: '#102030', opacity: 0.30, radius: 12, borderWidth: 2 });
    assert(sCustom.includes('rgba(16,32,48,0.300)') && sCustom.includes('border: 2px solid'), 'hex color & custom border');

    assert(!sCustom.includes('box-shadow: none'), 'standalone panel has a shadow');
    for (const mode of ['none', 'blur', 'liquid']) {
        assert(buildSurfaceStyle(mode, { opacity: 0 }).includes('box-shadow: none'), 'no shadow on transparent glass');
        assert(buildSurfaceStyle(mode, { highContrast: true }).includes('2px solid #ffffff'), 'contrast border');
    }

    // bindGlassStyle reacts cleanly when BMS attaches/detaches bms-popup-blurred
    const handlers = new Map();
    let styleWrites = 0;
    let lastStyle = '';
    const styleActor = {
        add_style_class_name: c => classes.add(c),
        remove_style_class_name: c => classes.delete(c),
        has_style_class_name: c => classes.has(c),
        connect: (sig, fn) => { handlers.set(sig, fn); return 1; },
        set_style: s => { styleWrites++; lastStyle = s; },
    };
    bindGlassStyle(styleActor, (_blurred, mode) => mode);
    assert(lastStyle === 'none' && styleWrites === 1, 'initial fallback mode');
    classes.add('bms-popup-blurred');
    handlers.get('style-changed')();
    assert(lastStyle === 'blur' && styleWrites === 2, 'switches to blur mode');
    classes.add('bms-popup-liquid-glass');
    handlers.get('style-changed')();
    assert(lastStyle === 'liquid' && styleWrites === 3, 'switches to liquid glass mode');
    handlers.get('style-changed')();
    assert(styleWrites === 3, 'no redundant rewrite when glass mode unchanged');
}

// 5. Mounted devices classification & stable ID priority
{
    const fakeMount = ({ name, uri, uuid, removable, ejectable, shadowed = false }) => ({
        is_shadowed: () => shadowed,
        get_uuid: () => uuid,
        get_name: () => name,
        get_root: () => ({ get_uri: () => uri }),
        get_default_location: () => ({ get_uri: () => uri }),
        get_volume: () => null,
        get_drive: () => ({ is_removable: () => removable, can_eject: () => ejectable }),
        can_eject: () => ejectable,
        can_unmount: () => true,
        get_icon: () => null,
    });
    const usb = fakeMount({ name: 'USB Drive', uri: 'file:///media/usb', uuid: 'u1', removable: true, ejectable: true });
    const smb = fakeMount({ name: 'NAS', uri: 'smb://nas/share', uuid: null, removable: false, ejectable: false });
    const fixed = fakeMount({ name: 'Data', uri: 'file:///mnt/data', uuid: 'f1', removable: false, ejectable: false });
    const trash = fakeMount({ name: 'Trash', uri: 'trash:///', uuid: null, removable: false, ejectable: false });

    assert(stableDeviceId(usb) === 'mount:u1', 'mount UUID priority');
    assert(stableDeviceId(smb) === 'uri:smb://nas/share', 'fallback URI ID');

    const entries = buildMountedDeviceEntries([usb, smb, fixed, trash], {
        showMountedDevices: true,
        showRemovableDevices: true,
        showNetworkDevices: true,
        showFixedDevices: false,
        hiddenMountedDevices: [],
    });
    assert(entries.length === 2, `expected usb + smb only (got ${entries.length})`);
    assert(entries.some(e => e.category === 'removable') && entries.some(e => e.category === 'network'), 'categories');
}

// 6. A late callback from the previous session cannot release a newer operation.
{
    const callbacks = [];
    const mount = {
        unmount_with_operation: (...args) => callbacks.push(args.at(-1)),
        unmount_with_operation_finish() {},
    };
    const results = [];
    const done = result => results.push(result);
    const op = unmountMountedDevice({ mount }, done);
    cancelMountedDeviceOperations();
    assert(op.is_cancelled(), 'unmount cancelled on disable');
    unmountMountedDevice({ mount }, done);
    callbacks[0](mount);
    assert(ejectMountedDevice({ mount }, done) === null && results[0].busy, 'new operation still busy');
    callbacks[1](mount);
    assert(results.length === 2 && results[1].ok, 'cancelled callback suppressed');

    const volume = {
        can_eject: () => true,
        eject_with_operation: (...args) => callbacks.push(args.at(-1)),
        eject_with_operation_finish() { throw new Error('busy volume'); },
    };
    ejectMountedDevice({ mount, volume }, done);
    callbacks[2](volume);
    assert(!results[2].ok && results[2].error.message === 'busy volume', 'volume eject fallback error');
}

// 7. Shared directory scans, ordered prefixes across batches and precise invalidation.
const tmpDir = Gio.File.new_for_path(GLib.dir_make_tmp('aqua-test-XXXXXX'));
const names = Array.from({ length: 529 }, (_, i) => `item-${(i * 53) % 529}.txt`);
try {
    for (const name of [...names, '.hidden']) {
        const file = tmpDir.get_child(name);
        file.create(Gio.FileCreateFlags.NONE, null).close(null);
        file.set_attribute_uint64('time::modified', 1700000000 + Number.parseInt(name.slice(5)) || 1,
            Gio.FileQueryInfoFlags.NONE, null);
    }
    let scans = 0;
    let details = 0;
    const folder = {
        get_uri: () => tmpDir.get_uri(),
        enumerate_children_async(...args) { scans++; tmpDir.enumerate_children_async(...args); },
        enumerate_children_finish: tmpDir.enumerate_children_finish,
        get_child(name) { details++; return tmpDir.get_child(name); },
    };
    const reader = new Gio.Cancellable();
    const icon = enumerateRecent(folder, reader, 'name', 4);
    const stack = enumerateRecent(folder, null, 'name', 32);
    reader.cancel();
    assert((await icon).error, 'cancelled reader gets no listing');
    const result = await stack;
    assert(!result.error && result.total === names.length, 'other reader survives and excludes dotfiles');
    const expected = names.slice().sort((a, b) => a.localeCompare(b));
    assert(result.files.every((f, i) => f.get_name() === expected[i]), 'multi-batch sort by name');
    assert(scans === 1 && details === 32, 'shared enumeration and limited metadata queries');

    invalidateFolderCache(folder.get_uri().slice(0, -1));
    const subset = await enumerateRecent(folder, null, 'name', 2);
    assert(subset.files.length === 2 && scans === 1, 'prefix-related sibling keeps cached results');

    const old = enumerateRecent(folder, null, 'newest', 4);
    invalidateFolderCache(folder.get_uri());
    await old;
    const fresh = await enumerateRecent(folder, null, 'newest', 4);
    assert(scans === 3, 'invalidated in-flight scan cannot repopulate cache');
    assert(fresh.files.map(f => f.get_name()).join() ===
        'item-528.txt,item-527.txt,item-526.txt,item-525.txt', 'newest four across all batches');

    const typed = await enumerateRecent(folder, null, 'type', 80);
    assert(typed.files.length === 64 && typed.files.every((f, i) => f.get_name() === expected[i]),
        'type ties ordered by name with a hard limit');
    const last = new Gio.Cancellable();
    const cancelled = enumerateRecent(folder, last, 'name', 4);
    last.cancel();
    assert((await cancelled).error, 'last reader cancels underlying work');
    const pending = enumerateRecent(folder, null, 'name', 4);
    clearFileCaches();
    assert((await pending).error, 'disable cancels pending scan');
    assert(!(await enumerateRecent(folder, null, 'name', 4)).error, 'fresh scan after re-enable');

    const info = new Gio.FileInfo();
    assert(!thumbnailUriForFileInfo(info), 'no thumbnail');
    info.set_attribute_byte_string('thumbnail::path', '/tmp/a"b.png');
    assert(thumbnailUriForFileInfo(info) === 'file:///tmp/a%22b.png', 'thumbnail URL escaping');
} finally {
    clearFileCaches();
    for (const name of [...names, '.hidden'])
        tmpDir.get_child(name).delete(null);
    tmpDir.delete(null);
}

// 8. Exercise the real callback path with no monitor on a user's Downloads directory.
{
    const watcher = Object.create(DownloadsWatcher.prototype);
    const file = name => Gio.File.new_for_path(`/tmp/${name}`);
    const events = Gio.FileMonitorEvent;
    const arrivals = [];
    watcher._delay = 1;
    watcher._uri = 'file:///tmp';
    watcher._onArrival = f => arrivals.push(f.get_basename());
    watcher._changed(file('test.part'), null, events.CREATED);
    assert(!watcher._refreshId, 'partial download ignored');
    watcher._changed(file('test.part'), file('test'), events.RENAMED);
    const timer = watcher._refreshId;
    for (let i = 0; i < 200; i++) watcher._changed(file(`test-${i}`), null, events.CREATED);
    assert(timer && timer === watcher._refreshId, 'one timer for the batch');
    await new Promise(resolve => { watcher._onChanged = resolve; });
    assert(arrivals.join() === 'test-199', 'one arrival for the latest file in a burst');
    watcher._changed(file('last'), null, events.MOVED_IN);
    watcher.destroy();
    assert(!watcher._refreshId && !watcher._arrival, 'destroy cancels queued callbacks');
}

print('services.test.js PASSED');
