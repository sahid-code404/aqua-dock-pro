// Live GTK 4 / Libadwaita Preferences smoke test.
// Registers GNOME Shell's extensions gresource, initializes Adw, constructs ALL 8
// preference pages against the strict compiled schema, toggles sensitivity switches,
// and verifies deterministic cleanup with zero errors.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

const EXT_GRESOURCE = '/usr/share/gnome-shell/org.gnome.Shell.Extensions.src.gresource';
if (GLib.file_test(EXT_GRESOURCE, GLib.FileTest.EXISTS)) {
    const res = Gio.Resource.load(EXT_GRESOURCE);
    Gio.resources_register(res);
}

const { buildAllPages } = await import('../prefs/pages.js');

function assert(cond, msg) {
    if (!cond) throw new Error(`FAIL: ${msg}`);
}

Adw.init();

const schemaDir = GLib.getenv('AQUA_SCHEMA_DIR');
assert(schemaDir, 'AQUA_SCHEMA_DIR must be set');
const source = Gio.SettingsSchemaSource.new_from_directory(
    schemaDir,
    Gio.SettingsSchemaSource.get_default(),
    false
);
const schema = source.lookup('org.gnome.shell.extensions.aqua-dock-pro', false);
const settings = new Gio.Settings({ settings_schema: schema });

const win = new Adw.PreferencesWindow();
const cleanups = [];
const ctx = {
    window: win,
    settings,
    metadata: { uuid: 'aqua-dock-pro@shaque', version: 400, url: 'https://github.com/sahid-code404/aqua-dock-pro' },
    addCleanup: fn => cleanups.push(fn),
    trackCancellable: () => () => {},
};

const pages = buildAllPages(ctx);
assert(pages.length === 8, `expected 8 preference pages, got ${pages.length}`);
for (const page of pages) win.add(page);

// Exercise reactive sensitivity bindings across all pages
settings.set_boolean('multi-monitor', false);
settings.set_boolean('pill-thickness-auto', false);
settings.set_string('auto-hide-mode', 'never');
settings.set_string('auto-hide-mode', 'dodge');
settings.set_boolean('pressure-sense', true);
settings.set_string('left-click-action', 'cycle');
settings.set_boolean('tooltip-use-menu-theme', false);
settings.set_string('preview-overflow-mode', 'pages');
settings.set_boolean('show-custom-folder', true);
settings.set_boolean('show-custom-dock-items', true);
settings.set_boolean('show-mounted-devices', false);
settings.set_double('background-opacity', 0.0);
settings.set_double('launcher-bg-opacity', 0.0);
settings.set_double('launcher-pill-opacity', 0.0);
settings.set_double('tooltip-bg-opacity', 0.0);
settings.set_double('menu-bg-opacity', 0.0);
settings.set_double('preview-bg-opacity', 0.0);
settings.set_double('downloads-bg-opacity', 0.0);
settings.set_double('downloads-item-opacity', 0.0);
settings.set_boolean('blur-effect', false);

// Verify live sliderRow drag AND typing without Enter commit magnification immediately!
function findWidget(root, pred) {
    if (!root) return null;
    if (pred(root)) return root;
    let c = root.get_first_child?.();
    while (c) {
        const hit = findWidget(c, pred);
        if (hit) return hit;
        c = c.get_next_sibling?.();
    }
    return null;
}
const magRow = findWidget(pages[1], w => w instanceof Adw.ActionRow && w.title === 'Peak magnification');
assert(magRow !== null, 'Peak magnification sliderRow found');
const magScale = findWidget(magRow, w => w instanceof Gtk.Scale);
const magSpin = findWidget(magRow, w => w instanceof Gtk.SpinButton);
assert(magScale && magSpin, 'Peak magnification has both Gtk.Scale slider and Gtk.SpinButton');
magScale.get_adjustment().set_value(2.55);
assert(Math.abs(settings.get_double('magnification') - 2.55) < 1e-4, 'slider drag commits magnification live');
magSpin.set_text('1.45');
assert(Math.abs(settings.get_double('magnification') - 1.45) < 1e-4, 'typing into SpinButton commits magnification live without Enter');
settings.reset('magnification');

for (const fn of cleanups.splice(0)) fn();
win.destroy();

print('prefsSmoke.test.js PASSED (all 8 GTK4/Adw pages constructed & exercised)');
