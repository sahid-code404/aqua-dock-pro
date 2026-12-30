// Tests GSettings schema completeness, readConfig(), migrations, and key classification.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    AUTOHIDE_KEYS,
    ENTRY_KEYS,
    GEOMETRY_KEYS,
    INDICATOR_KEYS,
    MAGNIFICATION_KEYS,
    MOTION_KEYS,
    POPUP_KEYS,
    REBUILD_KEYS,
    SETTINGS_VERSION,
    STYLE_KEYS,
    SettingsStore,
    migrateSettings,
    readConfig,
} from '../core/settings.js';

function assert(cond, msg) {
    if (!cond) throw new Error(`FAIL: ${msg}`);
}

const schemaDir = GLib.getenv('AQUA_SCHEMA_DIR');
assert(schemaDir, 'AQUA_SCHEMA_DIR must be set');

const source = Gio.SettingsSchemaSource.new_from_directory(
    schemaDir,
    Gio.SettingsSchemaSource.get_default(),
    false
);
const schema = source.lookup('org.gnome.shell.extensions.aqua-dock-pro', false);
assert(schema !== null, 'schema found in AQUA_SCHEMA_DIR');

const settings = new Gio.Settings({ settings_schema: schema });

// Migration bumps version 1 -> SETTINGS_VERSION cleanly
settings.set_int('settings-version', 1);
migrateSettings(settings);
assert(settings.get_int('settings-version') === SETTINGS_VERSION, 'migrateSettings bumped version');

// readConfig succeeds and returns valid defaults matching user-tuned defaults
const cfg = readConfig(settings);
assert(cfg.position === 'bottom', 'default position bottom');
assert(Math.abs(cfg.dockScale - 1.15) < 1e-6, 'default dockScale 1.15');
assert(cfg.iconSize === Math.round(58 * 1.15), 'default scaled iconSize 67');
assert(cfg.edgeMargin === 2, 'default edgeMargin 2');
assert(cfg.indicatorStyle === 'glow-dots', 'default indicatorStyle glow-dots');
assert(cfg.launcherIconSize === 90, 'default launcherIconSize 90');
assert(Math.abs(cfg.bgOpacity - 0.10) < 1e-6, 'default bgOpacity 0.10');
assert(cfg.blurEffect === true, 'default blurEffect true');
assert(cfg.downloadsBlurEffect === true, 'default downloadsBlurEffect true');
assert(cfg.revealInFullscreen === false, 'default revealInFullscreen false (matches top bar)');
assert(cfg.zoomMax > 1.0 && cfg.zoomRange >= 40, 'default magnification valid');

// Verify every panel/pill opacity key supports exact 0.00 minimum opacity
const opacityKeys = [
    ['background-opacity', 'bgOpacity'],
    ['launcher-bg-opacity', 'launcherBgOpacity'],
    ['launcher-pill-opacity', 'launcherPillOpacity'],
    ['tooltip-bg-opacity', 'tooltipBgOpacity'],
    ['menu-bg-opacity', 'menuBgOpacity'],
    ['preview-bg-opacity', 'previewBgOpacity'],
    ['downloads-bg-opacity', 'downloadsBgOpacity'],
    ['downloads-item-opacity', 'downloadsItemOpacity'],
];
for (const [key, prop] of opacityKeys) {
    settings.set_double(key, 0.0);
    const c0 = readConfig(settings);
    assert(c0[prop] === 0.0, `${key} must accept 0.0 opacity (got ${c0[prop]})`);
    settings.reset(key);
}

// Verify every behavioral key in schema is accounted for (no forgotten or typo keys)
const passiveOrDirect = new Set([
    'settings-version',
    'focus-dock-shortcut',
    'left-click-action',
    'middle-click-action',
    'scroll-action',
    'click-to-minimize',
    'drag-to-open',
    'lock-layout',
]);
const classified = new Set([
    ...REBUILD_KEYS,
    ...ENTRY_KEYS,
    ...GEOMETRY_KEYS,
    ...STYLE_KEYS,
    ...INDICATOR_KEYS,
    ...MAGNIFICATION_KEYS,
    ...AUTOHIDE_KEYS,
    ...MOTION_KEYS,
    ...POPUP_KEYS,
    ...passiveOrDirect,
]);

for (const key of schema.list_keys()) {
    assert(classified.has(key), `schema key "${key}" is unclassified in core/settings.js`);
}
for (const key of classified) {
    assert(schema.has_key(key), `classified key "${key}" does not exist in schema!`);
}

// Verify dock-scale scales iconSize and zoomRange proportionally
settings.set_double('dock-scale', 1.5);
const scaled = readConfig(settings);
assert(scaled.iconSize === Math.round(58 * 1.5), 'dock-scale scales iconSize');
assert(scaled.zoomRange === Math.round(155 * 1.5), 'dock-scale scales zoomRange');

// Verify 0ms synchronous leading-edge live apply in SettingsStore (no trailing debounce starvation!)
{
    let calls = 0;
    let lastChange = null;
    const store = new SettingsStore(settings, (_cfg, change) => {
        calls++;
        lastChange = change;
    });
    settings.set_double('background-opacity', 0.42);
    assert(calls === 1, `background-opacity applied synchronously in 0ms (calls=${calls})`);
    assert(lastChange.style === true && lastChange.geometry === false,
        'background-opacity classified as O(1) style (no full relayout!)');
    settings.reset('background-opacity');
    store.flushNow();
    settings.set_string('indicator-style', 'pill');
    assert(lastChange.indicators === true && lastChange.geometry === false,
        'indicator-style classified as lightweight indicator update (no full relayout!)');
    settings.reset('indicator-style');
    store.destroy();
}

print(`settings.test.js PASSED (${schema.list_keys().length} schema keys verified)`);
