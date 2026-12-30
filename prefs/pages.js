// All 8 GTK 4 / Libadwaita preference pages for AquaDockPro,
// with accurate sensitivity bindings and shared MountedDeviceStore reuse.

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

import { _ } from '../core/i18n.js';
import { MountedDeviceStore } from '../services/mountedDevices.js';
import {
    bindSettingSignal,
    buildCustomItemsGroup,
    colorRow,
    comboRow,
    confirmResetAll,
    copyDiagnosticsReport,
    escapeMarkup,
    exportSettingsJson,
    folderChooserRow,
    iconChooserRow,
    importSettingsJson,
    makeGroup,
    makePage,
    shortcutRow,
    sliderRow,
    switchRow,
} from './widgets.js';

export function buildAllPages(ctx) {
    return [
        buildDockPage(ctx),
        buildMotionPage(ctx),
        buildBehaviorPage(ctx),
        buildWidgetsPage(ctx),
        buildDownloadsPage(ctx),
        buildDevicesPage(ctx),
        buildAccessibilityPage(ctx),
        buildAboutPage(ctx),
    ];
}

function buildDockPage(ctx) {
    const page = makePage(_('Dock'), 'view-grid-symbolic');

    const placement = makeGroup(_('Placement & Displays'));
    placement.add(comboRow(ctx, 'dock-position', _('Screen edge'), [
        ['bottom', _('Bottom')], ['left', _('Left')], ['right', _('Right')],
    ]));
    placement.add(comboRow(ctx, 'dock-alignment', _('Alignment'), [
        ['start', _('Start')], ['center', _('Center')], ['end', _('End')],
    ]));
    placement.add(sliderRow(ctx, 'edge-margin', _('Floating edge gap (px)'), { min: 0, max: 14 }));
    placement.add(switchRow(ctx, 'multi-monitor', _('Show on all monitors')));
    const isoMon = switchRow(ctx, 'isolate-monitors', _('Isolate windows per monitor'));
    placement.add(isoMon);
    const syncIso = () => { isoMon.sensitive = ctx.settings.get_boolean('multi-monitor'); };
    syncIso();
    bindSettingSignal(ctx, 'multi-monitor', syncIso);
    page.add(placement);

    const geom = makeGroup(_('Size & Layout'));
    geom.add(sliderRow(ctx, 'icon-size', _('Icon size (px)'), { min: 26, max: 128 }));
    geom.add(sliderRow(ctx, 'icon-spacing', _('Icon spacing (px)'), { min: 0, max: 48 }));
    geom.add(sliderRow(ctx, 'dock-scale', _('Overall dock scale'), { min: 0.5, max: 2.0, step: 0.05, digits: 2 }));
    geom.add(switchRow(ctx, 'auto-shrink-to-fit', _('Auto-shrink to fit monitor')));
    page.add(geom);

    const glass = makeGroup(_('Liquid Glass & Pill Appearance'));
    glass.add(switchRow(ctx, 'blur-effect', _('Blur My Shell Liquid Glass'),
        _('Opts the dock and popovers into Blur My Shell blur / Liquid Glass pipelines.')));
    glass.add(switchRow(ctx, 'pill-thickness-auto', _('Automatic pill thickness')));
    const thickRow = sliderRow(ctx, 'pill-thickness', _('Custom pill thickness (px)'), { min: 36, max: 120 });
    glass.add(thickRow);
    const syncThick = () => { thickRow.sensitive = !ctx.settings.get_boolean('pill-thickness-auto'); };
    syncThick();
    bindSettingSignal(ctx, 'pill-thickness-auto', syncThick);

    glass.add(sliderRow(ctx, 'dock-radius', _('Corner radius (px)'), { min: 0, max: 40 }));
    glass.add(sliderRow(ctx, 'background-opacity', _('Pill background opacity'), { min: 0.0, max: 1.0, step: 0.05, digits: 2 }));
    glass.add(colorRow(ctx, 'pill-color', _('Pill background color'), '', false));
    glass.add(colorRow(ctx, 'border-color', _('Pill border color')));
    glass.add(sliderRow(ctx, 'border-width', _('Pill border width (px)'), { min: 0, max: 6 }));
    page.add(glass);

    const items = makeGroup(_('Dock Sections'));
    items.add(switchRow(ctx, 'lock-layout', _('Lock dock layout')));
    items.add(switchRow(ctx, 'show-apps-button', _('Show Applications launcher button')));
    const appsAction = comboRow(ctx, 'apps-button-action', _('Applications button opens'), [
        ['launcher', _('AquaDockPro Launcher')],
        ['overview', _('GNOME Overview')],
    ]);
    items.add(appsAction);
    const launcherIconSize = sliderRow(ctx, 'launcher-icon-size', _('Launchpad icon size (px)'), {
        min: 40, max: 160, step: 2,
    });
    items.add(launcherIconSize);
    const appsIcon = iconChooserRow(ctx, 'apps-button-icon', _('Applications button icon'));
    items.add(appsIcon);
    const syncAppsIcon = () => {
        const on = ctx.settings.get_boolean('show-apps-button');
        const isLauncher = ctx.settings.get_string('apps-button-action') !== 'overview';
        appsAction.sensitive = on;
        launcherIconSize.sensitive = on && isLauncher;
        appsIcon.sensitive = on;
    };
    syncAppsIcon();
    bindSettingSignal(ctx, 'show-apps-button', syncAppsIcon);
    bindSettingSignal(ctx, 'apps-button-action', syncAppsIcon);
    items.add(switchRow(ctx, 'show-trash', _('Show Trash icon')));
    page.add(items);

    return page;
}

function buildMotionPage(ctx) {
    const page = makePage(_('Motion'), 'preferences-desktop-effects-symbolic');

    const mag = makeGroup(_('Magnification'));
    mag.add(sliderRow(ctx, 'magnification', _('Peak magnification'), { min: 1.0, max: 3.5, step: 0.05, digits: 2 }));
    mag.add(sliderRow(ctx, 'zoom-range', _('Magnification spread (px)'), { min: 40, max: 500, step: 5 }));
    mag.add(sliderRow(ctx, 'magnification-curve', _('Curve sharpness'), { min: 0.5, max: 5.0, step: 0.1, digits: 1 }));
    mag.add(sliderRow(ctx, 'hover-lift', _('Hover lift (px)'), { min: 0, max: 24 }));
    page.add(mag);

    const spring = makeGroup(_('Analytical Spring Physics'));
    spring.add(sliderRow(ctx, 'animation-smoothness', _('Response time (ms)'), { min: 5, max: 300, step: 5 }));
    spring.add(sliderRow(ctx, 'spring-tension', _('Spring tension'), { min: 0.1, max: 1.0, step: 0.05, digits: 2 }));
    spring.add(sliderRow(ctx, 'spring-damping', _('Spring damping'), { min: 0.2, max: 1.0, step: 0.05, digits: 2 }));
    page.add(spring);

    const bounce = makeGroup(_('Bounce & Genie'));
    bounce.add(sliderRow(ctx, 'bounce-height', _('Bounce height (px)'), { min: 0, max: 80, step: 2 }));
    bounce.add(sliderRow(ctx, 'bounce-decay', _('Bounce decay'), { min: 0.30, max: 0.95, step: 0.05, digits: 2 }));
    bounce.add(switchRow(ctx, 'enable-genie-effect', _('Genie minimize target geometry')));
    const genieDur = sliderRow(ctx, 'genie-duration', _('Genie reference duration (ms)'), { min: 50, max: 1000, step: 10 });
    bounce.add(genieDur);
    const syncGenie = () => { genieDur.sensitive = ctx.settings.get_boolean('enable-genie-effect'); };
    syncGenie();
    bindSettingSignal(ctx, 'enable-genie-effect', syncGenie);
    page.add(bounce);

    return page;
}

function buildBehaviorPage(ctx) {
    const page = makePage(_('Behavior'), 'preferences-system-symbolic');

    const hide = makeGroup(_('Auto-Hide & Intellihide'));
    hide.add(comboRow(ctx, 'auto-hide-mode', _('Auto-hide mode'), [
        ['never', _('Never')], ['dodge', _('Intellihide (Dodge Windows)')], ['always', _('Always Hide')],
    ]));
    const hideDelay = sliderRow(ctx, 'hide-delay', _('Hide delay (ms)'), { min: 0, max: 2000, step: 25 });
    const revDelay = sliderRow(ctx, 'reveal-pressure', _('Reveal delay (ms)'), { min: 0, max: 1000, step: 25 });
    const handle = switchRow(ctx, 'show-autohide-handle', _('Show subtle edge handle while hidden'));
    const fsReveal = switchRow(ctx, 'reveal-in-fullscreen', _('Allow revealing dock in fullscreen'),
        _('Off by default so fullscreen videos and games stay completely uninterrupted like the top bar.'));
    const pressure = switchRow(ctx, 'pressure-sense', _('Hardware edge pressure reveal'),
        _('Uses Mutter pointer barriers instead of polling.'));
    const sens = sliderRow(ctx, 'pressure-sense-sensitivity', _('Pressure sensitivity'), { min: 0.0, max: 1.0, step: 0.05, digits: 2 });
    hide.add(hideDelay);
    hide.add(revDelay);
    hide.add(handle);
    hide.add(fsReveal);
    hide.add(pressure);
    hide.add(sens);

    const syncHide = () => {
        const active = ctx.settings.get_string('auto-hide-mode') !== 'never';
        hideDelay.sensitive = active;
        revDelay.sensitive = active;
        handle.sensitive = active;
        fsReveal.sensitive = active;
        pressure.sensitive = active;
        sens.sensitive = active && ctx.settings.get_boolean('pressure-sense');
    };
    syncHide();
    bindSettingSignal(ctx, 'auto-hide-mode', syncHide);
    bindSettingSignal(ctx, 'pressure-sense', syncHide);
    page.add(hide);

    const input = makeGroup(_('Mouse & Scroll Actions'));
    input.add(comboRow(ctx, 'left-click-action', _('Left-click action'), [
        ['smart', _('Smart (Focus / Cycle / Minimize)')],
        ['minimize', _('Minimize / Restore')],
        ['cycle', _('Cycle Windows')],
        ['preview', _('Show Window Previews')],
        ['nothing', _('Do Nothing')],
    ]));
    const clickMin = switchRow(ctx, 'click-to-minimize', _('Click focused app to minimize'));
    input.add(clickMin);
    const syncClick = () => { clickMin.sensitive = ctx.settings.get_string('left-click-action') === 'smart'; };
    syncClick();
    bindSettingSignal(ctx, 'left-click-action', syncClick);

    input.add(comboRow(ctx, 'middle-click-action', _('Middle-click action'), [
        ['new-window', _('Open New Window')], ['smart', _('Smart Action')], ['nothing', _('Do Nothing')],
    ]));
    input.add(comboRow(ctx, 'scroll-action', _('Scroll wheel / touchpad action'), [
        ['minimize-restore', _('Minimize / Restore')], ['cycle', _('Cycle Windows')], ['nothing', _('Do Nothing')],
    ]));
    input.add(switchRow(ctx, 'drag-to-open', _('Drag icon out of dock to open new window')));
    page.add(input);

    const ws = makeGroup(_('Workspaces & Shortcuts'));
    ws.add(switchRow(ctx, 'isolate-workspaces', _('Isolate running apps to current workspace')));
    ws.add(shortcutRow(ctx, 'focus-dock-shortcut', _('Focus dock shortcut')));
    page.add(ws);

    return page;
}

function buildWidgetsPage(ctx) {
    const page = makePage(_('Widgets'), 'preferences-desktop-appearance-symbolic');

    const ind = makeGroup(_('Running Indicators & Badges'));
    ind.add(comboRow(ctx, 'indicator-style', _('Indicator style'), [
        ['dot', _('Single Dot')], ['dots', _('Window Count Dots')],
        ['line', _('Line')], ['pill', _('Pill')],
        ['glow', _('Glow Dot')], ['glow-dots', _('Glow Dots')],
    ]));
    ind.add(sliderRow(ctx, 'indicator-size', _('Indicator size (px)'), { min: 3, max: 14 }));
    const winCount = switchRow(ctx, 'show-window-count', _('Show multiple dots for open windows'));
    ind.add(winCount);
    const syncWinCount = () => {
        const s = ctx.settings.get_string('indicator-style');
        winCount.sensitive = s === 'dots' || s === 'glow-dots';
    };
    syncWinCount();
    bindSettingSignal(ctx, 'indicator-style', syncWinCount);
    ind.add(colorRow(ctx, 'indicator-color', _('Indicator color')));

    ind.add(switchRow(ctx, 'show-badges', _('Show notification badges')));
    ind.add(colorRow(ctx, 'badge-color', _('Badge color')));
    ind.add(colorRow(ctx, 'badge-text-color', _('Badge text color')));
    page.add(ind);

    const launcher = makeGroup(
        _('Application Launcher (Launchpad)'),
        _('App grid columns and row spacing adjust automatically to fit the width and height.')
    );
    launcher.add(sliderRow(ctx, 'launcher-width', _('Launchpad width (px)'), { min: 480, max: 1920, step: 10 }));
    launcher.add(sliderRow(ctx, 'launcher-height', _('Launchpad height (px)'), { min: 360, max: 1200, step: 10 }));
    launcher.add(switchRow(ctx, 'launcher-show-suggestions', _('Show Suggestions section')));
    const lpBlur = switchRow(ctx, 'launcher-blur-effect', _('Blur Launchpad with Liquid Glass'));
    launcher.add(lpBlur);
    launcher.add(sliderRow(ctx, 'launcher-radius', _('Corner radius (px)'), { min: 0, max: 40 }));
    launcher.add(sliderRow(ctx, 'launcher-bg-opacity', _('Background opacity'), { min: 0.0, max: 1.0, step: 0.05, digits: 2 }));
    launcher.add(colorRow(ctx, 'launcher-bg-color', _('Background color'), '', false));
    launcher.add(colorRow(ctx, 'launcher-text-color', _('Text color')));
    launcher.add(sliderRow(ctx, 'launcher-pill-opacity', _('Category pill opacity'), { min: 0.0, max: 1.0, step: 0.05, digits: 2 }));
    launcher.add(colorRow(ctx, 'launcher-pill-color', _('Category pill color'), '', false));
    launcher.add(colorRow(ctx, 'launcher-border-color', _('Border color')));
    launcher.add(sliderRow(ctx, 'launcher-border-width', _('Border width (px)'), { min: 0, max: 6 }));
    const syncLpBlur = () => { lpBlur.sensitive = ctx.settings.get_boolean('blur-effect'); };
    syncLpBlur();
    bindSettingSignal(ctx, 'blur-effect', syncLpBlur);
    page.add(launcher);

    const tip = makeGroup(_('Tooltip'));
    tip.add(switchRow(ctx, 'show-tooltip', _('Show app name tooltip')));
    tip.add(sliderRow(ctx, 'tooltip-delay', _('Show delay (ms)'), { min: 0, max: 2000, step: 10 }));
    tip.add(switchRow(ctx, 'tooltip-use-menu-theme', _('Match context menu theme & blur')));
    const tipBlur = switchRow(ctx, 'tooltip-blur-effect', _('Blur tooltip with Liquid Glass'));
    const tipRad = sliderRow(ctx, 'tooltip-radius', _('Tooltip corner radius (px)'), { min: 0, max: 30 });
    const tipOp = sliderRow(ctx, 'tooltip-bg-opacity', _('Tooltip background opacity'), { min: 0.0, max: 1.0, step: 0.05, digits: 2 });
    const tipBg = colorRow(ctx, 'tooltip-bg-color', _('Tooltip background color'), '', false);
    const tipFg = colorRow(ctx, 'tooltip-text-color', _('Tooltip text color'));
    const tipBc = colorRow(ctx, 'tooltip-border-color', _('Tooltip border color'));
    const tipBw = sliderRow(ctx, 'tooltip-border-width', _('Tooltip border width (px)'), { min: 0, max: 6 });
    for (const r of [tipBlur, tipRad, tipOp, tipBg, tipFg, tipBc, tipBw]) tip.add(r);
    const syncTip = () => {
        const custom = !ctx.settings.get_boolean('tooltip-use-menu-theme');
        const masterBlur = ctx.settings.get_boolean('blur-effect');
        tipBlur.sensitive = custom && masterBlur;
        for (const r of [tipRad, tipOp, tipBg, tipFg, tipBc, tipBw]) r.sensitive = custom;
    };
    syncTip();
    bindSettingSignal(ctx, 'tooltip-use-menu-theme', syncTip);
    bindSettingSignal(ctx, 'blur-effect', syncTip);
    page.add(tip);

    const menu = makeGroup(_('Context Menus'));
    menu.add(switchRow(ctx, 'menu-use-gnome-default', _('Use native GNOME app menu')));
    const menuBlur = switchRow(ctx, 'menu-blur-effect', _('Blur context menus with Liquid Glass'));
    menu.add(menuBlur);
    menu.add(sliderRow(ctx, 'menu-radius', _('Menu corner radius (px)'), { min: 0, max: 30 }));
    menu.add(sliderRow(ctx, 'menu-bg-opacity', _('Menu background opacity'), { min: 0.0, max: 1.0, step: 0.05, digits: 2 }));
    menu.add(colorRow(ctx, 'menu-bg-color', _('Menu background color'), '', false));
    menu.add(colorRow(ctx, 'menu-text-color', _('Menu text color')));
    menu.add(colorRow(ctx, 'menu-border-color', _('Menu border color')));
    menu.add(sliderRow(ctx, 'menu-border-width', _('Menu border width (px)'), { min: 0, max: 6 }));
    const syncMenuBlur = () => { menuBlur.sensitive = ctx.settings.get_boolean('blur-effect'); };
    syncMenuBlur();
    bindSettingSignal(ctx, 'blur-effect', syncMenuBlur);
    page.add(menu);

    const prev = makeGroup(_('Live Window Previews'));
    prev.add(switchRow(ctx, 'show-previews', _('Show live window previews on hover')));
    prev.add(sliderRow(ctx, 'preview-delay', _('Preview show delay (ms)'), { min: 100, max: 3000, step: 50 }));
    prev.add(sliderRow(ctx, 'preview-size', _('Thumbnail width (px)'), { min: 80, max: 400, step: 10 }));
    prev.add(comboRow(ctx, 'preview-window-mode', _('Windows shown'), [
        ['hidden', _('Hidden / Other Workspaces Only')], ['all', _('All Application Windows')],
    ]));
    prev.add(switchRow(ctx, 'preview-close-buttons', _('Show close button on previews')));
    prev.add(comboRow(ctx, 'preview-overflow-mode', _('Overflow handling'), [
        ['summary', _('Compact Overflow Summary')], ['pages', _('Paginated Previews')],
    ]));
    const pageSize = sliderRow(ctx, 'preview-page-size', _('Windows per page'), { min: 1, max: 8 });
    prev.add(pageSize);
    const syncPage = () => { pageSize.sensitive = ctx.settings.get_string('preview-overflow-mode') === 'pages'; };
    syncPage();
    bindSettingSignal(ctx, 'preview-overflow-mode', syncPage);
    prev.add(switchRow(ctx, 'preview-keyboard-navigation', _('Keyboard navigation inside previews')));
    prev.add(switchRow(ctx, 'preview-window-actions', _('Right-click window actions menu')));
    const prevBlur = switchRow(ctx, 'preview-blur-effect', _('Blur previews with Liquid Glass'));
    prev.add(prevBlur);
    prev.add(sliderRow(ctx, 'preview-radius', _('Preview corner radius (px)'), { min: 0, max: 30 }));
    prev.add(sliderRow(ctx, 'preview-bg-opacity', _('Preview background opacity'), { min: 0.0, max: 1.0, step: 0.05, digits: 2 }));
    prev.add(colorRow(ctx, 'preview-bg-color', _('Preview background color'), '', false));
    prev.add(colorRow(ctx, 'preview-text-color', _('Preview text color')));
    prev.add(colorRow(ctx, 'preview-border-color', _('Preview border color')));
    prev.add(sliderRow(ctx, 'preview-border-width', _('Preview border width (px)'), { min: 0, max: 6 }));
    const syncPrevBlur = () => { prevBlur.sensitive = ctx.settings.get_boolean('blur-effect'); };
    syncPrevBlur();
    bindSettingSignal(ctx, 'blur-effect', syncPrevBlur);
    page.add(prev);

    return page;
}

function buildDownloadsPage(ctx) {
    const page = makePage(_('Downloads'), 'folder-download-symbolic');

    const stack = makeGroup(_('Downloads & Folder Stacks'));
    stack.add(switchRow(ctx, 'show-downloads', _('Show Downloads stack in dock')));
    stack.add(switchRow(ctx, 'show-custom-folder', _('Show additional custom folder stack')));
    const customFolder = folderChooserRow(ctx, 'custom-folder-uri', _('Custom folder'));
    stack.add(customFolder);
    const syncCustomFolder = () => { customFolder.sensitive = ctx.settings.get_boolean('show-custom-folder'); };
    syncCustomFolder();
    bindSettingSignal(ctx, 'show-custom-folder', syncCustomFolder);

    stack.add(switchRow(ctx, 'use-folder-metadata-icons', _('Display plain folder icon instead of macOS file stack')));
    stack.add(comboRow(ctx, 'downloads-view', _('Default stack view'), [
        ['auto', _('Automatic (Fan ≤ 9, else Grid)')],
        ['fan', _('macOS Fan')],
        ['grid', _('macOS Grid')],
        ['list', _('Compact List')],
    ]));
    stack.add(sliderRow(ctx, 'downloads-max-files', _('Maximum files in Fan view'), { min: 3, max: 11 }));
    stack.add(comboRow(ctx, 'downloads-sort', _('Sort order'), [
        ['newest', _('Date Modified')], ['name', _('Name')], ['type', _('File Kind')],
    ]));
    const dlBlur = switchRow(ctx, 'downloads-blur-effect', _('Liquid Glass blur on stack popovers & pills'));
    stack.add(dlBlur);
    const syncDlBlur = () => { dlBlur.sensitive = ctx.settings.get_boolean('blur-effect'); };
    syncDlBlur();
    bindSettingSignal(ctx, 'blur-effect', syncDlBlur);
    page.add(stack);

    const style = makeGroup(_('Stack Popover & Item Styling'));
    style.add(sliderRow(ctx, 'downloads-border-radius', _('Popover corner radius (px)'), { min: 0, max: 40 }));
    style.add(sliderRow(ctx, 'downloads-bg-opacity', _('Popover background opacity'), { min: 0.0, max: 1.0, step: 0.05, digits: 2 }));
    style.add(colorRow(ctx, 'downloads-pill-color', _('Popover background color'), '', false));
    style.add(colorRow(ctx, 'downloads-border-color', _('Popover border color')));
    style.add(sliderRow(ctx, 'downloads-border-width', _('Popover border width (px)'), { min: 0, max: 6 }));
    style.add(sliderRow(ctx, 'downloads-item-radius', _('Fan pill corner radius (px)'), { min: 0, max: 28 }));
    style.add(sliderRow(ctx, 'downloads-item-opacity', _('Fan pill background opacity'), { min: 0.0, max: 1.0, step: 0.05, digits: 2 }));
    style.add(colorRow(ctx, 'downloads-item-color', _('Fan pill background color'), '', false));
    style.add(colorRow(ctx, 'downloads-item-border-color', _('Fan pill border color')));
    style.add(sliderRow(ctx, 'downloads-item-border-width', _('Fan pill border width (px)'), { min: 0, max: 6 }));
    style.add(colorRow(ctx, 'downloads-item-font-color', _('Item text color')));
    page.add(style);

    page.add(buildCustomItemsGroup(ctx));
    return page;
}

function buildDevicesPage(ctx) {
    const page = makePage(_('Devices'), 'drive-removable-media-symbolic');

    const cats = makeGroup(_('Mounted Devices'));
    cats.add(switchRow(ctx, 'show-mounted-devices', _('Show mounted devices in dock')));
    const rem = switchRow(ctx, 'show-removable-devices', _('Removable drives, phones & cameras'));
    const net = switchRow(ctx, 'show-network-devices', _('Network mounts (SMB, SFTP, DAV)'));
    const fix = switchRow(ctx, 'show-fixed-devices', _('Fixed local volumes'));
    cats.add(rem);
    cats.add(net);
    cats.add(fix);
    const syncCats = () => {
        const on = ctx.settings.get_boolean('show-mounted-devices');
        rem.sensitive = on; net.sensitive = on; fix.sensitive = on;
    };
    syncCats();
    bindSettingSignal(ctx, 'show-mounted-devices', syncCats);
    page.add(cats);

    const liveGroup = makeGroup(_('Currently Mounted'), _('Toggle visibility of individual mounted devices.'));
    const liveRows = [];
    const store = new MountedDeviceStore(() => rebuildLive());
    ctx.addCleanup(() => store.destroy());

    const rebuildLive = () => {
        for (const r of liveRows.splice(0)) liveGroup.remove(r);
        const hidden = new Set(ctx.settings.get_strv('hidden-mounted-devices'));
        const entries = store.getEntries({
            showMountedDevices: true,
            showRemovableDevices: true,
            showNetworkDevices: true,
            showFixedDevices: true,
            hiddenMountedDevices: [...hidden],
            includeHidden: true,
        });
        if (entries.length === 0) {
            const empty = new Adw.ActionRow({ title: escapeMarkup(_('No mounted devices detected')) });
            liveGroup.add(empty);
            liveRows.push(empty);
            return;
        }
        for (const entry of entries) {
            const row = new Adw.SwitchRow({
                title: escapeMarkup(entry.name),
                subtitle: escapeMarkup(`${entry.category} · ${entry.uri}`),
                active: !hidden.has(entry.deviceId),
            });
            row.connect('notify::active', () => {
                const next = new Set(ctx.settings.get_strv('hidden-mounted-devices'));
                if (row.active) next.delete(entry.deviceId);
                else next.add(entry.deviceId);
                ctx.settings.set_strv('hidden-mounted-devices', [...next].sort());
            });
            liveGroup.add(row);
            liveRows.push(row);
        }
    };

    rebuildLive();
    bindSettingSignal(ctx, 'hidden-mounted-devices', rebuildLive);
    page.add(liveGroup);

    return page;
}

function buildAccessibilityPage(ctx) {
    const page = makePage(_('Accessibility'), 'preferences-desktop-accessibility-symbolic');
    const group = makeGroup(_('Accessibility & Contrast'));
    group.add(switchRow(ctx, 'reduce-motion', _('Reduce motion'),
        _('Disables spring, bounce, and popover animations in addition to system settings.')));
    group.add(switchRow(ctx, 'high-contrast', _('High contrast mode'),
        _('Uses solid high-contrast backgrounds and crisp white borders across dock UI.')));
    group.add(sliderRow(ctx, 'interface-text-scale', _('Interface text scale'), { min: 1.0, max: 1.6, step: 0.05, digits: 2 }));
    group.add(switchRow(ctx, 'announce-item-status', _('Announce window & badge counts to screen readers')));
    page.add(group);
    return page;
}

function buildAboutPage(ctx) {
    const page = makePage(_('About'), 'help-about-symbolic');

    const info = makeGroup(_('AquaDockPro'));
    info.add(new Adw.ActionRow({
        title: escapeMarkup(_('Version')),
        subtitle: escapeMarkup(String(ctx.metadata.version ?? '')),
    }));

    const urlRow = new Adw.ActionRow({
        title: escapeMarkup(_('Project Repository')),
        subtitle: escapeMarkup(ctx.metadata.url || ''),
        activatable: true,
    });
    const openIcon = new Gtk.Image({ icon_name: 'external-link-symbolic' });
    urlRow.add_suffix(openIcon);
    urlRow.connect('activated', () => {
        if (!ctx.metadata.url) return;
        const launcher = new Gtk.UriLauncher({ uri: ctx.metadata.url });
        launcher.launch(ctx.window, null, null);
    });
    info.add(urlRow);
    page.add(info);

    const tools = makeGroup(_('Backup & Diagnostics'));
    const addAction = (title, subtitle, btnLabel, cssClass, handler) => {
        const row = new Adw.ActionRow({
            title: escapeMarkup(title),
            subtitle: escapeMarkup(subtitle),
        });
        const btn = new Gtk.Button({ label: btnLabel, valign: Gtk.Align.CENTER });
        if (cssClass) btn.add_css_class(cssClass);
        btn.connect('clicked', handler);
        row.add_suffix(btn);
        row.activatable_widget = btn;
        tools.add(row);
    };

    addAction(_('Export Settings'), _('Save all preferences to a JSON file.'), _('Export…'), null, () => exportSettingsJson(ctx));
    addAction(_('Import Settings'), _('Restore preferences from a JSON backup.'), _('Import…'), null, () => importSettingsJson(ctx));
    addAction(_('Copy Diagnostics'), _('Copies extension, Shell, OS, and modified key names (no values).'), _('Copy'), null, () => copyDiagnosticsReport(ctx));
    addAction(_('Reset All Settings'), _('Restore every AquaDockPro option to its default.'), _('Reset…'), 'destructive-action', () => confirmResetAll(ctx));
    page.add(tools);

    return page;
}
