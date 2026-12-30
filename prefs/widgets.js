// Reusable GTK 4 / Libadwaita preference widgets, custom dock items editor,
// and async JSON export / import / diagnostics helpers.
// Zero deprecated widgets (uses Adw.AlertDialog, Gtk.UriLauncher, async Gio.File I/O).

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';
import * as Config from 'resource:///org/gnome/Shell/Extensions/js/misc/config.js';

import { _, format } from '../core/i18n.js';
import {
    MAX_CUSTOM_ITEMS,
    isValidCustomUri,
    parseCustomItems,
    serializeCustomItems,
} from '../services/customItems.js';

export function escapeMarkup(text) {
    return GLib.markup_escape_text(String(text ?? ''), -1);
}

export function bindSettingSignal(ctx, key, fn) {
    const id = ctx.settings.connect(`changed::${key}`, fn);
    ctx.addCleanup(() => {
        try { ctx.settings.disconnect(id); } catch {}
    });
    return id;
}

export function makePage(title, iconName) {
    return new Adw.PreferencesPage({ title, icon_name: iconName });
}

export function makeGroup(title, description = '') {
    return new Adw.PreferencesGroup({
        title: escapeMarkup(title),
        description: description ? escapeMarkup(description) : '',
    });
}

export function switchRow(ctx, key, title, subtitle = '') {
    const row = new Adw.SwitchRow({
        title: escapeMarkup(title),
        subtitle: subtitle ? escapeMarkup(subtitle) : '',
    });
    ctx.settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

export function sliderRow(ctx, key, title, { min, max, step = 1, digits = 0, subtitle = '' }) {
    const isDouble = digits > 0 || !Number.isInteger(step);
    const readVal = () => (isDouble ? ctx.settings.get_double(key) : ctx.settings.get_int(key));
    const writeVal = v => {
        const clamped = Math.max(min, Math.min(max, v));
        if (isDouble) {
            const rounded = Number(clamped.toFixed(Math.max(2, digits)));
            if (Math.abs(ctx.settings.get_double(key) - rounded) > 1e-6)
                ctx.settings.set_double(key, rounded);
        } else {
            const iv = Math.round(clamped);
            if (ctx.settings.get_int(key) !== iv)
                ctx.settings.set_int(key, iv);
        }
    };

    const row = new Adw.ActionRow({
        title: escapeMarkup(title),
        subtitle: subtitle ? escapeMarkup(subtitle) : '',
    });
    const adj = new Gtk.Adjustment({
        lower: min,
        upper: max,
        step_increment: step,
        page_increment: step * 5,
        value: readVal(),
    });
    const scale = new Gtk.Scale({
        orientation: Gtk.Orientation.HORIZONTAL,
        adjustment: adj,
        draw_value: false,
        digits,
        valign: Gtk.Align.CENTER,
        width_request: 170,
    });
    try { scale.set_round_digits(digits); } catch {}
    const spin = new Gtk.SpinButton({
        adjustment: adj,
        digits,
        numeric: true,
        valign: Gtk.Align.CENTER,
        width_chars: digits > 0 ? 5 : 4,
    });

    let syncing = false;
    adj.connect('value-changed', () => {
        if (!syncing) writeVal(adj.value);
    });
    spin.connect('changed', () => {
        if (syncing) return;
        const parsed = Number.parseFloat(spin.get_text());
        if (Number.isFinite(parsed) && parsed >= min && parsed <= max)
            writeVal(parsed);
    });
    const focusCtrl = new Gtk.EventControllerFocus();
    focusCtrl.connect('leave', () => { try { spin.update(); } catch {} });
    spin.add_controller(focusCtrl);
    ctx.addCleanup(() => { try { spin.update(); } catch {} });

    bindSettingSignal(ctx, key, () => {
        const next = readVal();
        if (Math.abs(adj.value - next) > 1e-6) {
            syncing = true;
            adj.value = next;
            syncing = false;
        }
    });

    const box = new Gtk.Box({ spacing: 8, valign: Gtk.Align.CENTER });
    box.append(scale);
    box.append(spin);
    row.add_suffix(box);
    return row;
}

export function comboRow(ctx, key, title, choices, subtitle = '') {
    // choices: Array<[value, label]>
    const labels = choices.map(c => c[1]);
    const values = choices.map(c => c[0]);
    const row = new Adw.ComboRow({
        title: escapeMarkup(title),
        subtitle: subtitle ? escapeMarkup(subtitle) : '',
        model: Gtk.StringList.new(labels),
    });

    const syncFromSettings = () => {
        const cur = ctx.settings.get_string(key);
        const idx = values.indexOf(cur);
        if (idx >= 0 && row.selected !== idx) row.selected = idx;
    };
    syncFromSettings();

    row.connect('notify::selected', () => {
        const val = values[row.selected];
        if (val !== undefined && ctx.settings.get_string(key) !== val)
            ctx.settings.set_string(key, val);
    });
    bindSettingSignal(ctx, key, syncFromSettings);
    return row;
}

export function colorRow(ctx, key, title, subtitle = '', withAlpha = true) {
    const row = new Adw.ActionRow({
        title: escapeMarkup(title),
        subtitle: subtitle ? escapeMarkup(subtitle) : '',
    });
    const dialog = new Gtk.ColorDialog({ with_alpha: withAlpha });
    const btn = new Gtk.ColorDialogButton({ dialog, valign: Gtk.Align.CENTER });

    const syncFromSettings = () => {
        const rgba = new Gdk.RGBA();
        if (rgba.parse(ctx.settings.get_string(key)))
            btn.set_rgba(rgba);
    };
    syncFromSettings();

    btn.connect('notify::rgba', () => {
        const next = btn.get_rgba().to_string();
        if (ctx.settings.get_string(key) !== next)
            ctx.settings.set_string(key, next);
    });
    bindSettingSignal(ctx, key, syncFromSettings);

    row.add_suffix(btn);
    row.activatable_widget = btn;
    return row;
}

export function shortcutRow(ctx, key, title, subtitle = '') {
    const row = new Adw.EntryRow({
        title: escapeMarkup(title),
        show_apply_button: true,
    });
    if (subtitle) row.set_tooltip_text(subtitle);

    const syncFromSettings = () => {
        const arr = ctx.settings.get_strv(key);
        const cur = arr[0] ?? '';
        if (row.text !== cur) row.text = cur;
    };
    syncFromSettings();

    row.connect('apply', () => {
        const text = row.text.trim();
        if (!text) {
            ctx.settings.set_strv(key, []);
            return;
        }
        const [ok, keyval] = Gtk.accelerator_parse(text);
        if (ok && keyval > 0) {
            ctx.settings.set_strv(key, [text]);
        } else {
            showToast(ctx.window, _('Invalid accelerator syntax (example: <Super>d).'));
            syncFromSettings();
        }
    });
    bindSettingSignal(ctx, key, syncFromSettings);
    return row;
}

export function iconChooserRow(ctx, key, title) {
    const row = new Adw.ActionRow({ title: escapeMarkup(title) });
    const entry = new Gtk.Entry({
        valign: Gtk.Align.CENTER,
        width_chars: 18,
        placeholder_text: _('Theme name or file path'),
    });

    const sync = () => {
        const cur = ctx.settings.get_string(key);
        if (entry.text !== cur) entry.text = cur;
    };
    sync();
    entry.connect('changed', () => {
        const v = entry.text.trim();
        if (ctx.settings.get_string(key) !== v) ctx.settings.set_string(key, v);
    });
    entry.connect('activate', () => ctx.settings.set_string(key, entry.text.trim()));
    const focusCtrl = new Gtk.EventControllerFocus();
    focusCtrl.connect('leave', () => {
        const v = entry.text.trim();
        if (ctx.settings.get_string(key) !== v) ctx.settings.set_string(key, v);
    });
    entry.add_controller(focusCtrl);
    bindSettingSignal(ctx, key, sync);

    const browse = new Gtk.Button({
        icon_name: 'document-open-symbolic',
        valign: Gtk.Align.CENTER,
        tooltip_text: _('Choose Image File'),
    });
    browse.connect('clicked', () => {
        const dlg = new Gtk.FileDialog({ title: _('Choose Icon Image') });
        const filter = new Gtk.FileFilter();
        filter.add_pixbuf_formats();
        filter.set_name(_('Images'));
        const list = Gio.ListStore.new(Gtk.FileFilter);
        list.append(filter);
        dlg.set_filters(list);
        const c = new Gio.Cancellable();
        const untrack = ctx.trackCancellable(c);
        dlg.open(ctx.window, c, (d, res) => {
            untrack();
            try {
                const file = d.open_finish(res);
                const path = file?.get_path?.();
                if (path) ctx.settings.set_string(key, path);
                else if (file?.get_uri?.()) ctx.settings.set_string(key, file.get_uri());
            } catch {}
        });
    });

    const clear = new Gtk.Button({
        icon_name: 'edit-clear-symbolic',
        valign: Gtk.Align.CENTER,
        tooltip_text: _('Reset to Default Icon'),
    });
    clear.connect('clicked', () => ctx.settings.set_string(key, ''));

    row.add_suffix(entry);
    row.add_suffix(browse);
    row.add_suffix(clear);
    return row;
}

export function folderChooserRow(ctx, key, title) {
    const row = new Adw.ActionRow({ title: escapeMarkup(title) });
    const label = new Gtk.Label({
        valign: Gtk.Align.CENTER,
        ellipsize: Pango.EllipsizeMode.END,
        max_width_chars: 24,
        css_classes: ['dim-label'],
    });
    const sync = () => {
        const uri = ctx.settings.get_string(key);
        label.label = uri ? uri.replace(/^file:\/\//, '') : _('None selected');
    };
    sync();
    bindSettingSignal(ctx, key, sync);

    const pick = new Gtk.Button({
        icon_name: 'folder-open-symbolic',
        valign: Gtk.Align.CENTER,
        tooltip_text: _('Choose Folder'),
    });
    pick.connect('clicked', () => {
        const dlg = new Gtk.FileDialog({ title: _('Choose Folder') });
        const c = new Gio.Cancellable();
        const untrack = ctx.trackCancellable(c);
        dlg.select_folder(ctx.window, c, (d, res) => {
            untrack();
            try {
                const file = d.select_folder_finish(res);
                if (file) ctx.settings.set_string(key, file.get_uri());
            } catch {}
        });
    });

    const clear = new Gtk.Button({
        icon_name: 'edit-clear-symbolic',
        valign: Gtk.Align.CENTER,
        tooltip_text: _('Clear'),
    });
    clear.connect('clicked', () => ctx.settings.set_string(key, ''));

    row.add_suffix(label);
    row.add_suffix(pick);
    row.add_suffix(clear);
    return row;
}

function showToast(window, text) {
    try {
        window?.add_toast?.(new Adw.Toast({ title: text, timeout: 3 }));
    } catch {}
}

// ---------------------------------------------------------------------------
// Custom Dock Items Editor (Folders, Files, Web Links, Separators, Spacers)
// ---------------------------------------------------------------------------
function customTypeLabel(type) {
    switch (type) {
    case 'folder': return _('Folder');
    case 'file': return _('File');
    case 'url': return _('Web Link');
    case 'separator': return _('Separator');
    case 'spacer': return _('Spacer');
    default: return type;
    }
}

export function buildCustomItemsGroup(ctx) {
    const group = makeGroup(
        _('Custom Dock Items'),
        _('Add folders, files, web links, separators, or spacers to the locations section.')
    );
    group.add(switchRow(ctx, 'show-custom-dock-items', _('Enable custom dock items')));

    const addBar = new Adw.ActionRow({ title: escapeMarkup(_('Add Item')) });
    const box = new Gtk.Box({ spacing: 6, valign: Gtk.Align.CENTER });

    const appendItem = item => {
        const items = parseCustomItems(ctx.settings.get_strv('custom-dock-items'));
        if (items.length >= MAX_CUSTOM_ITEMS) {
            showToast(ctx.window, format(_('Maximum of %d custom items reached.'), MAX_CUSTOM_ITEMS));
            return;
        }
        items.push(item);
        ctx.settings.set_strv('custom-dock-items', serializeCustomItems(items));
    };

    const addBtn = (label, onClick) => {
        const b = new Gtk.Button({ label, valign: Gtk.Align.CENTER });
        b.connect('clicked', onClick);
        box.append(b);
    };

    addBtn(_('Folder'), () => {
        const dlg = new Gtk.FileDialog({ title: _('Add Folder Stack') });
        const c = new Gio.Cancellable();
        const untrack = ctx.trackCancellable(c);
        dlg.select_folder(ctx.window, c, (d, res) => {
            untrack();
            try {
                const f = d.select_folder_finish(res);
                if (f) appendItem({ id: GLib.uuid_string_random(), type: 'folder', uri: f.get_uri(), name: f.get_basename() || '' });
            } catch {}
        });
    });

    addBtn(_('File'), () => {
        const dlg = new Gtk.FileDialog({ title: _('Add File Shortcut') });
        const c = new Gio.Cancellable();
        const untrack = ctx.trackCancellable(c);
        dlg.open(ctx.window, c, (d, res) => {
            untrack();
            try {
                const f = d.open_finish(res);
                if (f) appendItem({ id: GLib.uuid_string_random(), type: 'file', uri: f.get_uri(), name: f.get_basename() || '' });
            } catch {}
        });
    });

    addBtn(_('Link'), () => {
        const dlg = new Adw.AlertDialog({
            heading: _('Add Web Link'),
            body: _('Enter a valid http:// or https:// address.'),
        });
        const form = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8 });
        const nameEntry = new Gtk.Entry({ placeholder_text: _('Label (optional)') });
        const urlEntry = new Gtk.Entry({ placeholder_text: 'https://example.com' });
        form.append(nameEntry);
        form.append(urlEntry);
        dlg.set_extra_child(form);
        dlg.add_response('cancel', _('Cancel'));
        dlg.add_response('add', _('Add'));
        dlg.set_response_appearance('add', Adw.ResponseAppearance.SUGGESTED);
        dlg.set_default_response('add');
        dlg.connect('response', (_d, resp) => {
            if (resp !== 'add') return;
            const uri = urlEntry.text.trim();
            if (!isValidCustomUri('url', uri)) {
                showToast(ctx.window, _('Please enter a URL starting with http:// or https://.'));
                return;
            }
            appendItem({
                id: GLib.uuid_string_random(),
                type: 'url',
                uri,
                name: nameEntry.text.trim() || uri,
            });
        });
        dlg.present(ctx.window);
    });

    addBtn(_('Separator'), () => appendItem({ id: GLib.uuid_string_random(), type: 'separator' }));
    addBtn(_('Spacer'), () => appendItem({ id: GLib.uuid_string_random(), type: 'spacer' }));

    addBar.add_suffix(box);
    group.add(addBar);

    const itemRows = [];
    const rebuild = () => {
        for (const r of itemRows.splice(0)) group.remove(r);
        const enabled = ctx.settings.get_boolean('show-custom-dock-items');
        addBar.sensitive = enabled;

        const items = parseCustomItems(ctx.settings.get_strv('custom-dock-items'));
        items.forEach((item, idx) => {
            const title = item.name || customTypeLabel(item.type);
            const subtitle = item.uri ? `${customTypeLabel(item.type)} · ${item.uri}` : customTypeLabel(item.type);
            const row = new Adw.ActionRow({
                title: escapeMarkup(title),
                subtitle: escapeMarkup(subtitle),
                sensitive: enabled,
            });

            const up = new Gtk.Button({ icon_name: 'go-up-symbolic', valign: Gtk.Align.CENTER, sensitive: idx > 0 });
            up.connect('clicked', () => {
                [items[idx - 1], items[idx]] = [items[idx], items[idx - 1]];
                ctx.settings.set_strv('custom-dock-items', serializeCustomItems(items));
            });
            const down = new Gtk.Button({ icon_name: 'go-down-symbolic', valign: Gtk.Align.CENTER, sensitive: idx < items.length - 1 });
            down.connect('clicked', () => {
                [items[idx + 1], items[idx]] = [items[idx], items[idx + 1]];
                ctx.settings.set_strv('custom-dock-items', serializeCustomItems(items));
            });
            const del = new Gtk.Button({ icon_name: 'user-trash-symbolic', valign: Gtk.Align.CENTER, css_classes: ['destructive-action'] });
            del.connect('clicked', () => {
                items.splice(idx, 1);
                ctx.settings.set_strv('custom-dock-items', serializeCustomItems(items));
            });

            row.add_suffix(up);
            row.add_suffix(down);
            row.add_suffix(del);
            group.add(row);
            itemRows.push(row);
        });
    };

    rebuild();
    bindSettingSignal(ctx, 'custom-dock-items', rebuild);
    bindSettingSignal(ctx, 'show-custom-dock-items', rebuild);
    return group;
}

// ---------------------------------------------------------------------------
// Async Settings Export, Import, Reset & Diagnostics (zero sync file I/O!)
// ---------------------------------------------------------------------------
export function exportSettingsJson(ctx) {
    const schema = ctx.settings.settings_schema;
    const values = {};
    for (const key of schema.list_keys()) {
        if (key === 'settings-version') continue;
        const variant = ctx.settings.get_value(key);
        values[key] = {
            type: variant.get_type_string(),
            value: variant.print(true),
        };
    }
    const payload = JSON.stringify({
        format: 1,
        uuid: ctx.metadata.uuid,
        extensionVersion: ctx.metadata.version,
        values,
    }, null, 2);

    const dlg = new Gtk.FileDialog({
        title: _('Export Settings'),
        initial_name: `aqua-dock-pro-v${ctx.metadata.version}-settings.json`,
    });
    const c = new Gio.Cancellable();
    const untrack = ctx.trackCancellable(c);
    dlg.save(ctx.window, c, (d, res) => {
        untrack();
        let file = null;
        try { file = d.save_finish(res); } catch { return; }
        if (!file) return;
        const wc = new Gio.Cancellable();
        const untrackW = ctx.trackCancellable(wc);
        const bytes = new GLib.Bytes(new TextEncoder().encode(payload));
        file.replace_contents_bytes_async(bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, wc, (f, wres) => {
            untrackW();
            try {
                f.replace_contents_finish(wres);
                showToast(ctx.window, _('Settings exported successfully.'));
            } catch (e) {
                showToast(ctx.window, format(_('Export failed: %s'), e.message));
            }
        });
    });
}

export function importSettingsJson(ctx) {
    const dlg = new Gtk.FileDialog({ title: _('Import Settings') });
    const c = new Gio.Cancellable();
    const untrack = ctx.trackCancellable(c);
    dlg.open(ctx.window, c, (d, res) => {
        untrack();
        let file = null;
        try { file = d.open_finish(res); } catch { return; }
        if (!file) return;
        const rc = new Gio.Cancellable();
        const untrackR = ctx.trackCancellable(rc);
        file.load_contents_async(rc, (f, rres) => {
            untrackR();
            try {
                const [, bytes] = f.load_contents_finish(rres);
                const doc = JSON.parse(new TextDecoder().decode(bytes));
                if (!doc || doc.format !== 1 || doc.uuid !== ctx.metadata.uuid ||
                    !doc.values || typeof doc.values !== 'object' || Array.isArray(doc.values)) {
                    throw new Error(_('Unrecognized AquaDockPro settings file.'));
                }

                const schema = ctx.settings.settings_schema;
                const parsed = [];
                for (const [key, rec] of Object.entries(doc.values)) {
                    if (key === 'settings-version' || !schema.has_key(key)) continue;
                    if (!rec || typeof rec.type !== 'string' || typeof rec.value !== 'string') continue;
                    const schemaKey = schema.get_key(key);
                    const expected = schemaKey.get_value_type().dup_string();
                    if (rec.type !== expected) continue;
                    const variant = GLib.Variant.parse(new GLib.VariantType(expected), rec.value, null, null);
                    if (!schemaKey.range_check(variant)) continue;
                    parsed.push([key, variant]);
                }

                const backup = parsed.map(([k]) => [k, ctx.settings.get_user_value(k)]);
                try {
                    for (const [k, v] of parsed) ctx.settings.set_value(k, v);
                } catch (applyErr) {
                    for (const [k, old] of backup) {
                        if (old) ctx.settings.set_value(k, old);
                        else ctx.settings.reset(k);
                    }
                    throw applyErr;
                }
                showToast(ctx.window, format(_('Imported %d settings.'), parsed.length));
            } catch (e) {
                showToast(ctx.window, format(_('Import failed: %s'), e.message));
            }
        });
    });
}

export function copyDiagnosticsReport(ctx) {
    const schema = ctx.settings.settings_schema;
    const changed = [];
    for (const key of schema.list_keys()) {
        if (key === 'settings-version') continue;
        if (ctx.settings.get_user_value(key) !== null) changed.push(key);
    }
    const osName = GLib.get_os_info('NAME') || 'Linux';
    const osVer = GLib.get_os_info('VERSION_ID') || '';
    const session = GLib.getenv('XDG_SESSION_TYPE') || 'unknown';
    const report = [
        `AquaDockPro v${ctx.metadata.version}`,
        `GNOME Shell: ${Config.PACKAGE_VERSION || 'unknown'}`,
        `Session: ${session}`,
        `OS: ${osName} ${osVer}`.trim(),
        `Changed settings (${changed.length}): ${changed.length ? changed.join(', ') : 'none'}`,
    ].join('\n');

    try {
        ctx.window.get_clipboard().set(report);
        showToast(ctx.window, _('Diagnostics report copied to clipboard.'));
    } catch {
        try {
            ctx.window.get_clipboard().set_text(report);
            showToast(ctx.window, _('Diagnostics report copied to clipboard.'));
        } catch (e) {
            showToast(ctx.window, format(_('Copy failed: %s'), e.message));
        }
    }
}

export function confirmResetAll(ctx) {
    const dlg = new Adw.AlertDialog({
        heading: _('Reset All Settings?'),
        body: _('Every AquaDockPro preference will be restored to its default value.'),
    });
    dlg.add_response('cancel', _('Cancel'));
    dlg.add_response('reset', _('Reset'));
    dlg.set_response_appearance('reset', Adw.ResponseAppearance.DESTRUCTIVE);
    dlg.set_default_response('cancel');
    dlg.connect('response', (_d, resp) => {
        if (resp !== 'reset') return;
        const schema = ctx.settings.settings_schema;
        for (const key of schema.list_keys()) {
            if (key === 'settings-version') continue;
            ctx.settings.reset(key);
        }
        showToast(ctx.window, _('All settings restored to defaults.'));
    });
    dlg.present(ctx.window);
}
