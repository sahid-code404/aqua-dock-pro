// Installed only in the isolated compositor by test-shell.sh --icons.
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

function wait(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

function displayConfig(method, params = null) {
    const name = 'org.gnome.Mutter.DisplayConfig';
    return new Promise((resolve, reject) => Gio.DBus.session.call(name, '/org/gnome/Mutter/DisplayConfig',
        name, method, params, null, 0, 2500, null, (bus, result) => {
            try { resolve(bus.call_finish(result).deepUnpack()); } catch (error) { reject(error); }
        }));
}

async function setScale(scale) {
    const [serial, monitors] = await displayConfig('GetCurrentState');
    const layout = monitors.map(([[connector], modes], i) => [
        i * (2880 / scale), 0, i === 0 ? scale : 1, 0, i === 0, [[connector, modes[0][0], {}]],
    ]);
    const params = new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})', [serial, 1, layout, {}]);
    await displayConfig('ApplyMonitorsConfig', params);
    await wait(650);
}

async function pixels(x, y, size) {
    // Align the capture boundary to a whole physical pixel at quarter scales.
    const left = x - x % 4, top = y - y % 4;
    const width = Math.ceil((x + size - left) / 4) * 4;
    const height = Math.ceil((y + size - top) / 4) * 4;
    const stream = Gio.MemoryOutputStream.new_resizable();
    await new Shell.Screenshot().screenshot_area(left, top, width, height, stream);
    stream.close(null);
    const input = Gio.MemoryInputStream.new_from_bytes(stream.steal_as_bytes());
    return GdkPixbuf.Pixbuf.new_from_stream(input, null).read_pixel_bytes();
}

async function compare(item, state) {
    const icon = item._icon;
    const [x, y] = icon.get_transformed_position().map(Math.round);
    const [size] = icon.get_transformed_size().map(Math.round);
    if (!icon.mapped || size !== icon.icon_size || !icon.opacity)
        throw new Error(`Unexpected icon allocation during ${state}`);
    const actual = await pixels(x, y, size);
    const ref = new St.Icon({gicon: item.entry.gicon, icon_size: size, x, y, opacity: icon.opacity});
    Main.uiGroup.add_child(ref);
    icon.opacity = 0;
    try {
        await wait(150);
        if (!actual.equal(await pixels(x, y, size)))
            throw new Error(`Rendered pixels differ from St.Icon during ${state}`);
    } finally {
        icon.opacity = ref.opacity;
        ref.destroy();
    }
}

export default class IconRendering extends Extension {
    enable() {
        this._exercise()
            .then(() => console.log('Aqua smoke passed'))
            .catch(error => console.error('Aqua smoke failed', error))
            .finally(() => global.context.terminate());
    }

    disable() {}

    async _exercise() {
        await wait(1500);
        Main.overview.hide();
        await wait(600);
        const ext = Main.extensionManager.lookup('aqua-dock-pro@shaque').stateObj;
        for (const scale of [1, 1.25, 1.5, 2]) {
            if (scale !== 1) await setScale(scale);
            for (const edge of ['bottom', 'left', 'right']) {
                ext._settings.raw.set_string('dock-position', edge);
                await wait(500);
                const dock = ext._docks[0];
                const item = dock._items.find(actor => actor.entry?.appId === 'aqua-test.desktop');
                const index = dock._items.indexOf(item);
                if (!item || dock._geom.position !== edge || dock._geom.monitor.width !== 2880 / scale)
                    throw new Error(`Unexpected layout at ${scale} on ${edge}`);
                await compare(item, 'rest');
                dock._engine.setPointer(dock._geom.chips[index].center);
                await wait(500);
                await compare(item, 'hover');
                item.setPressed(true);
                await wait(150);
                await compare(item, 'press');
                item.setPressed(false);
                dock._engine.setPointer(null);
                await wait(500);
            }
            console.log('Aqua smoke native pixels matched on all three edges at scale', scale);
        }
    }
}
