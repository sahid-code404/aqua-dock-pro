// Test-only extension installed by scripts/test-shell.sh in a temporary home.
import System from 'system';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

function check(ok, message) {
    if (!ok) throw new Error(message);
}

function wait(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

export default class ShellSmoke extends Extension {
    enable() {
        this._exercise()
            .then(ext => this._checkTeardown(ext))
            .then(() => console.log('Aqua smoke passed'))
            .catch(error => console.error('Aqua smoke failed', error))
            .finally(() => global.context.terminate());
    }

    disable() {}

    async _checkWindow(ext) {
        const settings = ext._settings.raw;
        settings.set_int('hide-delay', 40);
        const child = Gio.Subprocess.new(['gjs', '-c', `
            imports.gi.versions.Gtk = '4.0';
            const { Gtk, GLib } = imports.gi;
            Gtk.init();
            const second = new Gtk.Window({ title: 'Aqua second window' });
            second.present();
            const window = new Gtk.Window({ title: 'Aqua test window' });
            window.present();
            new GLib.MainLoop(null, false).run();
        `], Gio.SubprocessFlags.NONE);
        try {
            let win;
            // Wayland can announce the title before the first client buffer is mapped.
            for (let i = 0; i < 60; i++) {
                await wait(50);
                win = global.display.list_all_windows().find(w => w.title === 'Aqua test window');
                if (win?.get_compositor_private()?.mapped && win.has_focus()) break;
            }
            check(win?.get_compositor_private()?.mapped && ext._dodgeWindows._windows.has(win), 'track mapped GTK window');
            const dock = ext._docks.find(d => d.monitorIndex === win.get_monitor());
            const second = global.display.list_all_windows().find(w => w.title === 'Aqua second window');
            await this._checkPreviews(dock, settings, [win, second]);
            win.maximize();
            await wait(650);
            const frame = win.get_frame_rect();
            check(frame.width >= dock._geom.monitor.width - 4, 'the GTK window has maximized');
            check(dock.isHidden && ext._docks.some(d => !d.isHidden), 'dodge only the covered monitor');
            win.minimize();
            await wait(600);
            check(!dock.isHidden, 'minimizing restores the dock');
            win.unminimize();
            win.make_fullscreen();
            await wait(450);
            check(dock.isHidden && !dock._hitZone.visible, 'fullscreen releases input');
            win.unmake_fullscreen();
        } finally {
            child.force_exit();
            await new Promise(resolve => child.wait_async(null, (proc, res) => resolve(proc.wait_finish(res))));
        }
        await wait(650);
        check(ext._docks.every(d => !d.isHidden), 'unmanaging a window restores the dock');
        console.log('Aqua smoke window overlap, minimize, fullscreen and removal passed');
    }

    async _checkPreviews(dock, settings, windows) {
        settings.set_string('preview-overflow-mode', 'pages');
        settings.set_int('preview-page-size', 1);
        await wait(150);
        const previews = dock._previews;
        const app = {get_windows: () => windows};
        const show = () => previews.showNow(app, () => dock._getPreviewAnchor(1), true);
        show();
        await wait(210);
        const box = previews._box;
        check(previews._pageCount === 2 && box.contains(global.stage.key_focus), 'keyboard preview opens');
        previews._turnPage(1);
        await wait(40);
        previews._turnPage(-1);
        await wait(250);
        check(previews._box === box && !previews._outgoing && previews._page === 0 &&
            previews._row.opacity === 255, 'preview page reversal keeps the panel');
        previews.hide();
        await wait(40);
        show();
        await wait(250);
        check(previews.isOpen && !previews._closing && previews._box.opacity === 255, 'preview re-entry');
        previews.hide(true);
        settings.reset('preview-overflow-mode');
        settings.reset('preview-page-size');
    }

    async _checkDrag(dock) {
        const drag = dock._drag;
        const idx = dock._entries.findIndex(e => e.appId === 'aqua-test.desktop');
        check(idx > 0, 'fixture pinned next to launcher');
        const item = dock._items[idx];
        const rect = dock._engine.getChipVisualRect(idx);
        const x = rect.x + rect.w / 2;
        const y = rect.y + rect.h / 2;
        const left = dock._engine.getChipVisualRect(0).x;
        check(drag.onPress(item, idx, x, y), 'start drag');
        drag._onStageMotion(x - 12, y);
        drag._onStageMotion(left, y);
        check(!drag._active.badge && drag._active.targetSlot === 0, 'reorder without badge');
        drag._onStageMotion(x, y - 250);
        await wait(80);
        check(drag._active.badge?.mapped && drag._active.badgeWidth > 0, 'drag outside shows badge');
        drag._onStageMotion(left, y);
        check(!drag._active.badge.visible && drag._active.slotGeom, 're-entry restores gap');
        drag._finish(0, 0, true);
        check(!drag._captureId, 'cancel releases the pointer before landing');
        await wait(350);
        check(dock._items[idx] === item && !drag._dropFlyer, 'cancel keeps order and removes flyer');
        check(!item.isDragging && !drag.isDragging && !drag._captureId, 'drag releases capture');
    }

    async _checkInteractions(dock) {
        const item = dock._items[1];
        const {iconSize, chips} = dock._geom;
        const icon = item._icon;
        const checkNative = size => {
            const [w, h] = icon.get_transformed_size();
            const [x, y] = icon.get_transformed_position();
            check(icon.icon_size === size && Math.abs(w - size) < 0.01 && Math.abs(h - size) < 0.01,
                'icon texture matches the displayed size');
            check(Math.abs(x - Math.round(x)) < 0.01 && Math.abs(y - Math.round(y)) < 0.01,
                'settled icon has a whole-pixel origin');
        };
        checkNative(iconSize);
        dock._engine.setPointer(chips[1].center);
        await wait(500);
        const zoomed = Math.round(iconSize * item._visual.scale_x);
        check(zoomed > iconSize && !dock._engine.isRunning, 'hover settles at a larger native size');
        checkNative(zoomed);
        item.setPressed(true);
        await wait(110);
        checkNative(zoomed);
        check(icon.opacity < 255 && !item._visual.has_effects(), 'press dims without offscreen effects');
        item.setMenuActive(true);
        item.setPressed(false);
        await wait(130);
        check(icon.opacity < 255, 'menu keeps the pressed state');
        item.setMenuActive(false);
        dock._engine.setPointer(null);
        await wait(60);
        const focus = dock._engine._focusPos[0];
        dock._engine.setPointer(chips[0].center);
        check(dock._engine._focusPos[0] === focus, 're-entry preserves the moving wave');
        await wait(80);
        dock._engine.setPointer(null);
        await wait(550);
        checkNative(iconSize);
        check(icon.opacity === 255, 'release restores opacity');
    }

    async _checkReversals(ext, dock) {
        const {container, pillHost} = dock;
        dock._autohide._setHidden(true, false);
        await wait(70);
        check(container.opacity === pillHost.opacity && container.translation_y === pillHost.translation_y,
            'icons and glass move together when hiding');
        dock._autohide.revealNow();
        await wait(350);
        check(container.mapped && container.opacity === 255 && pillHost.translation_y === 0 &&
            !dock._autohide._sliding, 'reveal reverses and settles');

        const trash = dock._itemMap.get('trash');
        ext._settings.raw.set_boolean('show-trash', false);
        ext._settings.flushNow();
        check(dock._exiting.get('trash') === trash && !trash.can_focus, 'removed tile leaves keyboard order');
        await wait(35);
        ext._settings.raw.set_boolean('show-trash', true);
        ext._settings.flushNow();
        await wait(300);
        check(!dock._exiting.size && dock._itemMap.get('trash') === trash && trash.can_focus &&
            trash.opacity === 255 && trash.scale_x === 1, 'restore interrupted tile without recreating it');

        const app = dock._items[1];
        const entry = app.entry;
        const refresh = count => app.updateEntry({...entry, running: count > 0, badgeCount: count,
            windowCount: count}, {...ext._settings.config, showBadges: true});
        refresh(1);
        await wait(50);
        refresh(0);
        await wait(40);
        refresh(2);
        await wait(240);
        check(app._badge.opacity === 255 && app._badgeLabel.text === '2' && app._indicatorBox.visible &&
            app._indicatorBox.opacity === 255, 'badge and running indicator reverse in place');
        app.updateEntry(entry, ext._settings.config);
    }

    async _checkMenu(dock) {
        dock.focusDock();
        dock._moveFocus(1);
        dock._moveFocus(-1);
        await wait(260);
        dock._openMenuFrozen(dock._items[0], 0);
        await wait(200);
        const menu = dock._menu;
        const sub = menu._menu._getMenuItems().find(i => i.menu).menu;
        sub.open();
        await wait(70);
        sub.close();
        await wait(45);
        sub.open();
        await wait(280);
        check(sub.isOpen && sub.actor.visible && sub.box.opacity === 255, 'interrupted submenu settles');
        menu.close(false);
        await wait(270);
        check(!menu._closing && !menu._modal.active && dock._engine._heldIndex === 0 &&
            global.stage.key_focus === dock._items[0], 'menu returns keyboard focus to the tile');
        dock._exitFocus();
        await wait(480);
    }

    async _exercise() {
        await wait(1500);
        if (Main.overview.visible) Main.overview.hide();
        await wait(450);
        const ext = Main.extensionManager.lookup('aqua-dock-pro@shaque').stateObj;
        const glass = Boolean(Main.extensionManager.lookup('blur-my-shell@aunetx'));
        const settings = ext._settings.raw;
        const mode = () => ext._docks[0]._pill._aquaLastGlassMode;
        console.log('Aqua smoke initial glass mode', mode(), 'monitors', ext._docks.length);
        check(ext._docks.length === 2, 'one dock per virtual monitor');
        check(mode() === (glass ? 'liquid' : 'none'), 'unexpected glass mode');

        await this._checkWindow(ext);
        const first = ext._docks[0];
        await this._checkReversals(ext, first);
        await this._checkDrag(first);
        await this._checkMenu(first);
        const tip = first._tooltip;
        const anchor = first._engine.getChipVisualRect(0);
        for (const immediate of [false, true]) {
            tip.show('apps', 'Applications', anchor, first._geom);
            await wait(220);
            check(tip._pill.mapped && tip._pill.opacity === 255, 'tooltip opens at rest');
            check(tip._caret.visible === !glass && tip._caret.opacity === 255, 'tooltip caret on re-entry');
            if (!immediate) {
                tip.hide();
                await wait(40);
                const opacity = tip._pill.opacity;
                tip.show('apps', 'Applications', anchor, first._geom);
                check(tip._pill.opacity === opacity, 'interrupted tooltip keeps its opacity');
                await wait(140);
            }
            tip.hide(immediate);
            await wait(180);
            check(!tip._caret.visible && !tip.getVisualRect(), 'tooltip and caret hide together');
        }
        settings.set_int('tooltip-delay', 120);
        await wait(400);
        tip.show('apps', 'Applications', anchor, first._geom);
        check(tip._timers.has('show'), 'delayed tooltip scheduled');
        tip.reposition({...anchor, x: anchor.x + 80});
        await wait(250);
        check(tip._visible && tip._lastAx === anchor.x + 80, 'delayed tooltip follows moving anchor');
        tip.hide(true);
        await wait(400);
        tip.show('apps', 'Applications', anchor, first._geom);
        settings.set_boolean('show-tooltip', false);
        await wait(200);
        check(!tip._pill.visible && !tip._timers.has('show'), 'disabling tooltips cancels pending display');
        settings.reset('show-tooltip');
        settings.reset('tooltip-delay');

        const stack = ext._downloadsStack;
        const index = first._entries.findIndex(e => e.kind === 'downloads');
        first._activateItem(first._items[index], index, 1);
        await wait(360);
        check(stack.isOpen && stack._isFan && stack._selectables.length > 0, 'open folder fan');
        for (const view of ['grid', 'list']) {
            settings.set_string('downloads-view', view);
            await wait(250);
            check(!stack._isFan && stack._gridCols === (view === 'grid' ? 4 : 1), 'switch to ' + view);
        }
        stack.close(true);
        check(!first._engine.isFrozen && !stack.isOpenOrClosing, 'dismiss folder and release dock');

        for (const position of ['bottom', 'left', 'right']) {
            settings.set_string('dock-position', position);
            await wait(280);
            await this._checkInteractions(ext._docks[0]);
            for (const dock of ext._docks) {
                const g = dock._geom;
                check(dock.container.mapped && g.position === position, 'mapped on selected edge');
                const {x, y, w, h} = g.pillRect;
                for (let i = 0; i < 20; i++) {
                    const t = i < 10 ? i / 10 : 2 - i / 10;
                    dock._handlePointerMove(x + w * (g.vert ? 0.5 : t), y + h * (g.vert ? t : 0.5));
                    await wait(12);
                }
                check(dock._engine.isMagnifying, 'sweep magnifies');
                dock._handlePointerLeave();
            }
            await wait(700);
            for (const dock of ext._docks) {
                check(!dock._engine.isRunning && !dock._magZone.visible, 'dock returns to rest');
                check(dock._pill.get_width() === dock._geom.pillRect.w, 'resting pill width');
                check(dock._pill.get_height() === dock._geom.pillRect.h, 'resting pill height');
            }
        }

        for (const enabled of [false, true]) {
            for (const key of ['blur-effect', 'show-trash', 'show-downloads', 'show-mounted-devices'])
                settings.set_boolean(key, enabled);
            await wait(300);
            check(Boolean(ext._downloadsWatcher) === enabled, 'downloads monitor lifetime');
            check(Boolean(ext._appTracker._trashMonitor) === enabled, 'trash monitor lifetime');
            check(Boolean(ext._appTracker._mountedDevices) === enabled, 'device monitor lifetime');
            check(mode() === (glass && enabled ? 'liquid' : 'none'), 'live blur toggle');
        }

        for (const enabled of [true, false]) {
            settings.set_boolean('reveal-in-fullscreen', enabled);
            settings.set_boolean('high-contrast', enabled);
            settings.set_boolean('pressure-sense', enabled);
            await wait(250);
            check(ext._docks.every(d => d.container.mapped), 'fullscreen tracking updated');
            check(mode() === (glass && !enabled ? 'liquid' : 'none'), 'contrast toggles glass');
        }
        const dock = ext._docks[0];
        const engine = dock._engine;
        engine.setPointer(dock._geom.chips[0].center);
        await wait(50);
        settings.set_boolean('reduce-motion', true);
        await wait(60);
        check(!engine.isRunning && engine._fish.value() === 1, 'reduced motion settles hover');
        engine.setPointer(null);
        check(!engine.isMagnifying, 'reduced motion releases hover');
        settings.set_boolean('reduce-motion', false);

        const launcher = ext._launcher;
        launcher.open(dock.monitorIndex);
        await wait(300);
        check(launcher.isOpen, 'launcher opens');
        launcher._cycleCategory(1);
        await wait(55);
        launcher._cycleCategory(-1);
        await wait(320);
        check(!launcher._slidingOut && launcher._gridScroll.opacity === 255, 'interrupted category change');
        if (launcher._rows.length) {
            launcher._selRow = launcher._selCol = 0;
            launcher._updateSelection(false);
        }
        const tile = launcher._selectedTile;
        const selected = tile._entry.id;
        const [x, y] = tile._iconWrap.get_transformed_position();
        launcher._beginTileDrag({tile, entry: tile._entry}, x + 50, y + 50);
        await wait(170);
        const image = launcher._dragActive.flyer.get_first_child();
        check(image.scale_x === 1 && image.icon_size === launcher._iconSize, 'launcher drag uses native size');
        launcher._endTileDrag(0, 0, false);
        await wait(320);
        check(!launcher._returningFlyer && launcher._panel.reactive, 'drag returns to launcher');
        settings.set_int('launcher-icon-size', 98);
        await wait(130);
        check(launcher._selectedTile?._entry.id === selected, 'launcher selection across reflow');
        launcher._entry.set_text('a');
        await wait(100);
        check(launcher._query === 'a', 'launcher search after keyboard selection');
        const panel = launcher._panel;
        launcher.close(false);
        await wait(45);
        launcher.open(dock.monitorIndex);
        await wait(520);
        check(launcher._panel === panel && launcher._query === 'a' && panel.opacity === 255 &&
            !launcher._timeline?.is_playing(), 'launcher reversal preserves search and stops its clock');
        launcher.close(true);

        engine.startBounce('apps', 'attention');
        await wait(1300);
        check(engine._wakeId && !engine.isRunning, 'frame clock stops between attention bursts');
        await wait(810);
        check(!engine._wakeId && engine.isRunning, 'attention resumes on the next burst');
        return ext;
    }

    // Start after _exercise returns so the probe releases its own references.
    async _checkTeardown(ext) {
        const soak = GLib.getenv('AQUA_TEST_SOAK') === '1';
        const refs = [];
        for (let i = 0; i < (soak ? 40 : 5); i++) {
            if (soak) {
                const services = [ext._appTracker, ext._launcher, ext._downloadsStack, ext._notifications];
                for (const obj of [...ext._docks, ...services]) refs.push(new WeakRef(obj));
            }
            const old = ext._docks;
            for (const d of old) d._engine.startBounce('apps', 'launch');
            await wait(65);
            ext.disable();
            check(old.every(d => !d.container && !d._engine.isRunning), 'teardown during bounce');
            check(!Main.uiGroup.get_children().some(a => a.name?.startsWith('aqua')), 'orphaned actors');
            ext.enable();
            await wait(130);
            check(ext._docks.length === 2, 're-enable creates both docks');
        }
        if (!soak) return;
        for (let attempt = 0; attempt < 4; attempt++) {
            await wait(500);
            System.gc();
        }
        const retained = refs.map(ref => ref.deref()?.constructor.name).filter(Boolean);
        console.log('Aqua smoke retained', retained.length, 'of', refs.length, retained.join(', '));
        check(!retained.length, 'retained dock or service controllers');
    }
}
