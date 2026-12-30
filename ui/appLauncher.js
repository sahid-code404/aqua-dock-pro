// Shared launcher. The stage grab owns input until dismissal, even over Wayland windows.

import Cairo from 'gi://cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    actorContainsPoint,
    closePopupMenu,
    eventTargetActor,
    hideOverviewSafe,
    openPopupMenu,
} from '../compat/shell.js';
import {
    bindGlassStyle,
    buildSurfaceStyle,
    clearGlassBlur,
    setGlassBlur,
    styleAquaMenuItems,
    styleMenuSurface,
    surfaceBlurFlags,
} from '../core/blur.js';
import { _ } from '../core/i18n.js';
import {
    ModalSession,
    SignalGroup,
    TimeoutGroup,
    animationsEnabled,
    applyAlpha,
    clamp,
    logError,
    parseRgbaUnit,
    syncMotionStyle,
} from '../core/utils.js';
import { stepSpringArray, travelDurationMs } from '../math/physics.js';
import { DRAG_THRESHOLD_PX, createDragFlyer, createIcon, settleDrag, showDragBadge } from './icons.js';

const TWO_PI = 2 * Math.PI;
const OPEN_SCALE_OMEGA = TWO_PI / 0.22;
const OPEN_ALPHA_OMEGA = TWO_PI / 0.17;
const CLOSE_SCALE_OMEGA = TWO_PI / 0.16;
const CLOSE_ALPHA_OMEGA = TWO_PI / 0.14;
const START_SCALE = 0.95;
const WHEEL_STEP_PX = 108;
const WHEEL_SPRING_OMEGA = TWO_PI / 0.19;
const KINETIC_FRICTION = 3.8;
const COAST_DELAY_MS = 38;

const CATEGORY_MAP = new Map([
    ['AudioVideo', 'Media'], ['Audio', 'Media'], ['Video', 'Media'],
    ['Development', 'Development'], ['Education', 'Education'], ['Game', 'Games'],
    ['Graphics', 'Graphics'], ['Network', 'Internet'], ['Office', 'Office'],
    ['Science', 'Science'], ['Settings', 'Settings'], ['System', 'System'],
    ['Utility', 'Utilities'],
]);

function categoryLabel(cat) {
    switch (cat) {
    case 'All': return _('All');
    case 'Development': return _('Development');
    case 'Education': return _('Education');
    case 'Games': return _('Games');
    case 'Graphics': return _('Graphics');
    case 'Internet': return _('Internet');
    case 'Media': return _('Media');
    case 'Office': return _('Office');
    case 'Science': return _('Science');
    case 'Settings': return _('Settings');
    case 'System': return _('System');
    case 'Utilities': return _('Utilities');
    default: return _('Other');
    }
}

function scoreAppMatch(app, queryLower) {
    if (!queryLower) return 1;
    const name = app.nameLower;
    if (name === queryLower) return 1000;
    if (name.startsWith(queryLower)) return 800 - (name.length - queryLower.length);
    const wordIdx = name.indexOf(` ${queryLower}`);
    if (wordIdx >= 0) return 600 - wordIdx;
    const subIdx = name.indexOf(queryLower);
    if (subIdx >= 0) return 450 - subIdx;
    if (app.keywordsLower.includes(queryLower)) return 300;
    if (app.descLower.includes(queryLower)) return 200;

    let qi = 0;
    for (let i = 0; i < name.length && qi < queryLower.length; i++) {
        if (name[i] === queryLower[qi]) qi++;
    }
    return qi === queryLower.length ? 100 : 0;
}

export class AppLauncher {
    constructor(getConfig, getDocks = null, getSettingsRaw = null, onOpenPreferences = null) {
        this._getConfig = getConfig;
        this._getDocks = getDocks;
        this._getSettingsRaw = getSettingsRaw;
        this._onOpenPreferences = onOpenPreferences;
        this._signals = new SignalGroup();
        this._timers = new TimeoutGroup();
        this._modal = new ModalSession(this._timers, 'AppLauncher');

        this._appSystem = Shell.AppSystem.get_default();
        this._appUsage = Shell.AppUsage.get_default();
        this._ifaceSettings = null;
        try {
            this._ifaceSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
        } catch {}

        this._catalog = null;
        this._open = false;
        this._panel = null;
        this._headerBox = null;
        this._searchRow = null;
        this._searchIcon = null;
        this._entry = null;
        this._moreBtn = null;
        this._filterScroll = null;
        this._gridViewport = null;
        this._gridScroll = null;
        this._gridHost = null;
        this._filterBar = null;
        this._filterButtons = new Map();
        this._categories = ['All'];
        this._slidingOut = null;
        this._pendingSlide = null;
        this._tileMenu = null;
        this._moreMenu = null;
        this._tileMenuAnchor = null;
        this._captureId = 0;
        this._swallowBtnInPanel = 0;
        this._lastShowSuggestions = true;
        this._fgColor = 'rgba(255,255,255,0.95)';

        // Drag-to-dock state
        this._dragPending = null;
        this._dragActive = null;
        this._returningFlyer = null;

        // Panel scale, opacity, grid and filter strip share one frame clock.
        this._pos = new Float64Array(4);
        this._vel = new Float64Array(4);
        this._timeline = null;
        this._frameId = 0;
        this._springActive = false;
        this._scrollMode = null;
        this._scrollTarget = 0;
        this._filterTarget = null;
        this._smoothEmaVel = 0;
        this._smoothLastEvUs = 0;

        this._query = '';
        this._category = 'All';
        this._rows = [];
        this._selRow = -1;
        this._selCol = -1;
        this._selectedTile = null;
        this._lastBlurOn = null;
        this._mouseMovedSinceOpen = false;
        this._reqPanelW = 828;
        this._reqPanelH = 566;
        this._reqIconSize = 90;
        this._panelW = 828;
        this._panelH = 566;
        this._padX = 22;
        this._innerW = 784;
        this._cols = 6;
        this._colGap = 9;
        this._iconSize = 90;
        this._tileW = 123;
        this._wrapPad = 7;
        this._iconLabelGap = 5;
        this._labelH = 19;
        this._rowGap = 8;
        this._gridInnerW = 783;

        this._signals.connect(this._appSystem, 'installed-changed', () => {
            this._catalog = null;
            if (this._open) this._render();
            else this.warmCatalog();
        });
        if (Main.overview) {
            this._signals.connect(Main.overview, 'showing', () => {
                if (this._open || this._panel) this.close(true);
            });
        }
        if (this._ifaceSettings) {
            this._signals.connect(this._ifaceSettings, 'changed::color-scheme', () => {
                if (this._open) this._applyTheme();
            });
        }
    }

    get isOpen() { return this._open; }
    get monitorIndex() { return this._lastMonitorIndex ?? -1; }
    get _hasOpenMenu() { return Boolean(this._tileMenu?.isOpen || this._moreMenu?.isOpen); }

    // Defer the initial scan until the Shell has had time to start.
    warmCatalog() {
        if (this._getConfig().appsButtonAction !== 'launcher') return;
        this._timers.addOnce(500, () => {
            this._timers.addIdle(() => {
                if (!this._catalog) this._ensureCatalog();
            }, undefined, 'warm-idle');
        }, 'warm-delay');
    }

    applySettings() {
        if (!this._panel) return;
        if (!this._open) {
            if (!animationsEnabled()) this._finalizePanel();
            return;
        }
        const cfg = this._getConfig();
        const nextW = clamp(cfg.launcherWidth ?? 828, 480, 1920);
        const nextH = clamp(cfg.launcherHeight ?? 566, 360, 1200);
        const nextReqIcon = clamp(cfg.launcherIconSize ?? 90, 40, 160);
        const showSug = cfg.launcherShowSuggestions !== false;
        const sizeChanged = nextW !== this._reqPanelW ||
            nextH !== this._reqPanelH ||
            nextReqIcon !== this._reqIconSize ||
            this._textScale !== (cfg.interfaceTextScale ?? 1);
        if (sizeChanged || showSug !== this._lastShowSuggestions) {
            this._lastShowSuggestions = showSug;
            const mon = Main.layoutManager.monitors[this._lastMonitorIndex] ?? Main.layoutManager.primaryMonitor;
            if (mon) {
                this._closeTileMenu();
                this._layoutPanel(mon, cfg);
                if (sizeChanged) this._textScale = null; // Existing tiles were built for previous dimensions.
            }
            this._queueGrid();
        }
        this._applyTheme();
    }

    toggle(monitorIndex = -1) {
        if (this._open) this.close(false);
        else this.open(monitorIndex);
    }

    _ensureCatalog() {
        if (this._catalog) return this._catalog;
        const list = [];
        for (const entry of this._appSystem.get_installed?.() ?? []) {
            const info = typeof entry?.should_show === 'function' ? entry : entry?.get_app_info?.();
            if (!info || !info.should_show()) continue;
            const id = info.get_id?.();
            if (!id) continue;
            const app = typeof entry?.activate === 'function' ? entry : this._appSystem.lookup_app(id);
            if (!app) continue;
            const name = app.get_name?.() || info.get_display_name?.() || '';
            if (!name) continue;
            const cats = (info.get_categories?.() || '').split(';').filter(Boolean);
            let category = 'Other';
            for (const c of cats) {
                const mapped = CATEGORY_MAP.get(c);
                if (mapped) { category = mapped; break; }
            }
            const keywords = (info.get_keywords?.() ?? []).join(' ').toLowerCase();
            list.push({
                id,
                app,
                name,
                nameLower: name.toLowerCase(),
                keywordsLower: keywords,
                descLower: (app.get_description?.() || info.get_description?.() || '').toLowerCase(),
                category,
                gicon: app.get_icon?.() ?? info.get_icon?.() ?? null,
            });
        }
        list.sort((a, b) => a.name.localeCompare(b.name));
        this._catalog = list;
        return list;
    }

    _isDark() {
        try {
            const scheme = this._ifaceSettings?.get_string('color-scheme') || '';
            return scheme !== 'prefer-light';
        } catch {
            return true;
        }
    }

    _buildSuggestions(catalog) {
        const limit = this._cols;
        const byId = new Map();
        for (const item of catalog) byId.set(item.id, item);
        const out = [];
        const append = apps => {
            for (const app of apps ?? []) {
                const item = byId.get(app.get_id());
                if (!item) continue;
                byId.delete(item.id);
                out.push(item);
                if (out.length === limit) break;
            }
        };
        append(this._appSystem.get_running?.());
        if (out.length < limit) append(AppFavorites.getAppFavorites().getFavorites?.());
        if (out.length < limit) append(this._appUsage?.get_most_used?.());
        if (out.length > 0 && out.length < limit) {
            for (const item of catalog) {
                if (!byId.has(item.id)) continue;
                byId.delete(item.id);
                out.push(item);
                if (out.length === limit) break;
            }
        }
        return out;
    }

    _layoutPanel(mon, cfg) {
        let topInset = 0;
        try {
            if (mon === Main.layoutManager.primaryMonitor && Main.panel?.visible)
                topInset = Main.panel.height || 0;
        } catch {}

        const dockReserve = (cfg.dockH ?? 76) + (cfg.edgeMargin ?? 5) + 22;
        const availW = Math.max(420, mon.width - (cfg.vertical ? dockReserve : 0) - 36);
        const availH = Math.max(360, mon.height - topInset - (cfg.vertical ? 0 : dockReserve) - 36);

        const reqW = clamp(cfg.launcherWidth ?? 828, 480, 1920);
        const reqH = clamp(cfg.launcherHeight ?? 566, 360, 1200);
        const reqIcon = clamp(cfg.launcherIconSize ?? 90, 40, 160);
        this._reqPanelW = reqW;
        this._reqPanelH = reqH;
        this._reqIconSize = reqIcon;

        const panelW = Math.min(availW, reqW);
        const panelH = Math.min(availH, reqH);
        this._panelW = panelW;
        this._panelH = panelH;

        const padX = clamp(Math.round(panelW * 0.0265), 14, 28);
        const innerW = Math.max(260, panelW - padX * 2);
        this._padX = padX;
        this._innerW = innerW;

        const topPad = clamp(Math.round(panelH * 0.024), 10, 18);
        const searchH = clamp(Math.round(panelH * 0.068), 34, 46);
        const searchGap = clamp(Math.round(panelH * 0.018), 8, 12);
        const pillGap = clamp(Math.round(panelH * 0.018), 8, 12);
        const bottomPad = clamp(Math.round(panelH * 0.024), 12, 18);
        const pillAreaH = 34;
        const chromeH = topPad + searchH + searchGap + 1 + pillAreaH + 1 + pillGap * 2 + bottomPad;
        const viewportH = Math.max(140, panelH - chromeH);

        // True 1:1 pixel icon size matching dock & system icons (clamped only if panel is too small)
        const textScale = clamp(cfg.interfaceTextScale ?? 1, 1.0, 1.6);
        const maxFitIcon = Math.max(40, Math.min(160, innerW - 36, viewportH - 42));
        const iconSize = clamp(reqIcon, 40, maxFitIcon);
        const wrapPad = clamp(Math.round(iconSize * 0.08), 5, 10);
        const colGap = clamp(Math.round(innerW * 0.012), 8, 16);
        const minTileW = iconSize + wrapPad * 2 + 16;
        const cols = clamp(Math.floor((innerW + colGap) / (minTileW + colGap)), 1, 12);
        const tileW = Math.floor((innerW - (cols - 1) * colGap) / cols);

        const labelH = Math.ceil(19 * textScale);
        const iconLabelGap = clamp(Math.round(iconSize * 0.06), 4, 8);
        const tileH = wrapPad * 2 + iconSize + iconLabelGap + labelH;
        const rowGap = clamp(Math.round((viewportH % Math.max(80, tileH)) / 5) + 4, 6, 16);

        this._cols = cols;
        this._colGap = colGap;
        this._tileW = tileW;
        this._iconSize = iconSize;
        this._wrapPad = wrapPad;
        this._iconLabelGap = iconLabelGap;
        this._labelH = labelH;
        this._rowGap = rowGap;
        this._gridInnerW = cols * tileW + (cols - 1) * colGap;

        let px = mon.x + Math.round((mon.width - panelW) * 0.5);
        let py = mon.y + topInset + Math.round((mon.height - topInset - (cfg.vertical ? 0 : dockReserve) - panelH) * 0.5);
        if (cfg.position === 'left')
            px = clamp(px, mon.x + dockReserve, mon.x + mon.width - panelW - 14);
        else if (cfg.position === 'right')
            px = clamp(px, mon.x + 14, mon.x + mon.width - dockReserve - panelW);
        py = clamp(py, mon.y + topInset + 14, mon.y + mon.height - (cfg.vertical ? 14 : dockReserve) - panelH);

        this._panel.set_size(panelW, panelH);
        this._panel.set_position(px, py);
        this._headerBox?.set_style(`padding: ${topPad}px ${padX}px 0 ${padX}px; spacing: ${searchGap}px;`);
        this._searchRow?.set_style(`height: ${searchH}px;`);
        this._gridViewport?.set_style(`margin-bottom: ${bottomPad}px;`);
    }

    open(monitorIndex = -1) {
        if (this._open || Main.overview?.visible) return;
        const mon = Main.layoutManager.monitors[monitorIndex] ?? Main.layoutManager.primaryMonitor;
        if (!mon) return;
        const index = mon.index ?? monitorIndex;
        this._modal.cancelSwallow(Main, true);
        if (this._panel && index !== this._lastMonitorIndex) this._finalizePanel(false);
        this._lastMonitorIndex = index;
        this._open = true;
        this._resetPointer();

        if (this._panel) {
            // Reverse a dismissal using the live spring state and existing grid.
            this._timers.cancel('close-panel');
            this._panel.reactive = true;
            this.applySettings();
            if (!this._catalog || this._gridScroll._query !== this._query ||
                this._gridScroll._category !== this._category)
                this._render();
        } else {
            this._buildPanel(mon);
        }
        this._modal.push(Main);
        this._attachStageCapture();
        this._focusSearchEntry();
        this._animatePanel();
    }

    // Synthetic enter/leave events during layout and keyboard scrolling should
    // not move the selection away from the keyboard's target.
    _resetPointer() {
        [this._openMouseX, this._openMouseY] = global.get_pointer();
        this._mouseMovedSinceOpen = false;
    }

    _buildPanel(mon) {
        const cfg = this._getConfig();
        this._lastShowSuggestions = cfg.launcherShowSuggestions !== false;
        this._query = '';
        this._category = 'All';
        this._selRow = this._selCol = -1;
        const panel = new St.BoxLayout({
            name: 'aquaAppLauncher',
            style_class: 'aqua-launcher',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            can_focus: true,
        });
        panel.set_pivot_point(0.5, 0.5);
        this._panel = panel;

        const headerBox = new St.BoxLayout({
            style_class: 'aqua-launcher-header',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._headerBox = headerBox;

        const searchRow = new St.BoxLayout({
            style_class: 'aqua-launcher-field',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        searchRow.get_layout_manager().set_spacing(8);
        this._searchRow = searchRow;

        // Crisp vector macOS Tahoe Applications "A" glyph tinted to exact foreground color
        const searchIcon = new St.DrawingArea({
            style_class: 'aqua-launcher-search-icon',
            width: 24,
            height: 24,
            y_align: Clutter.ActorAlign.CENTER,
        });
        searchIcon.connect('repaint', area => {
            const cr = area.get_context();
            try {
                const [w, h] = area.get_surface_size();
                const [r, g, b, a] = parseRgbaUnit(this._fgColor, 0.80);
                cr.scale(w / 24, h / 24);
                cr.setSourceRGBA(r, g, b, a);
                cr.setLineCap(Cairo.LineCap.ROUND);
                cr.setLineJoin(Cairo.LineJoin.ROUND);
                cr.setLineWidth(2.15);
                // Three balanced bars echoing the macOS App Store / Applications "A"
                cr.moveTo(10.6, 4.3);
                cr.lineTo(18.7, 19.3);
                cr.stroke();
                cr.moveTo(13.4, 4.3);
                cr.lineTo(5.3, 19.3);
                cr.stroke();
                cr.moveTo(4.0, 15.1);
                cr.lineTo(20.0, 15.1);
                cr.stroke();
            } finally {
                cr.$dispose();
            }
        });
        this._searchIcon = searchIcon;
        searchRow.add_child(searchIcon);

        const entry = new St.Entry({
            style_class: 'aqua-launcher-entry',
            hint_text: _('Applications'),
            can_focus: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        entry.clutter_text.set_editable(true);
        entry.clutter_text.set_cursor_visible(true);
        this._entry = entry;
        entry.clutter_text.connect('text-changed', () => {
            const query = entry.get_text().trim().toLowerCase();
            if (!this._open || query === this._query) return;
            this._query = query;
            if (this._mouseMovedSinceOpen) this._resetPointer();
            this._selRow = this._selCol = -1;
            this._queueGrid();
        });
        searchRow.add_child(entry);

        // Top-right horizontal 3-dots menu button (borderless Tahoe style with subtle hover pill)
        const moreBtn = new St.Button({
            name: 'aquaLauncherMoreBtn',
            style_class: 'aqua-launcher-more-menu-btn',
            can_focus: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: createIcon({
                icon_name: 'view-more-horizontal-symbolic',
                icon_size: 20,
            }),
            accessible_name: _('Launcher Options'),
        });
        moreBtn.connect('clicked', () => {
            if (!this._open) return;
            if (this._moreMenu?.isOpen) this._closeMoreMenu();
            else this._openMoreMenu();
        });
        this._moreBtn = moreBtn;
        searchRow.add_child(moreBtn);
        headerBox.add_child(searchRow);
        headerBox.add_child(new St.Widget({ style_class: 'aqua-launcher-divider' }));

        // Native system category pill strip with horizontal wheel scroll
        const filterScroll = new St.ScrollView({
            style_class: 'aqua-launcher-filter-scroll',
            hscrollbar_policy: St.PolicyType.EXTERNAL,
            enable_mouse_scrolling: false,
            vscrollbar_policy: St.PolicyType.NEVER,
            x_expand: true,
        });
        this._filterScroll = filterScroll;
        filterScroll.connect('scroll-event', (_a, ev) => this._onFilterScroll(ev));
        this._filterBar = new St.BoxLayout({
            style_class: 'aqua-launcher-filter-bar',
            orientation: Clutter.Orientation.HORIZONTAL,
        });
        this._filterBar.get_layout_manager().set_spacing(8);
        filterScroll.set_child(this._filterBar);
        headerBox.add_child(filterScroll);
        headerBox.add_child(new St.Widget({ style_class: 'aqua-launcher-divider' }));
        panel.add_child(headerBox);

        this._gridViewport = new St.Widget({
            style_class: 'aqua-launcher-viewport',
            layout_manager: new Clutter.BinLayout(),
            clip_to_allocation: true,
            x_expand: true,
            y_expand: true,
        });
        panel.add_child(this._gridViewport);
        this._gridScroll = null;
        this._gridHost = null;

        this._layoutPanel(mon, cfg);

        const anim = animationsEnabled();
        this._pos[0] = anim ? START_SCALE : 1;
        this._pos[1] = anim ? 0 : 1;
        this._vel.fill(0);
        panel.set_scale(this._pos[0], this._pos[0]);
        panel.opacity = this._pos[1] * 255;
        panel.connect('notify::mapped', () => this._syncTimeline());

        Main.uiGroup.add_child(panel);
        this._applyTheme();
        this._render();
    }

    _focusSearchEntry() {
        if (!this._entry || !this._open) return;
        try {
            const ct = this._entry.clutter_text;
            ct.set_editable(true);
            ct.set_cursor_visible(true);
            this._entry.grab_key_focus();
            ct.grab_key_focus();
            const len = this._entry.get_text()?.length ?? 0;
            ct.set_cursor_position(len);
            ct.set_selection(len, len);
        } catch {}
    }

    _animatePanel() {
        this._springActive = true;
        if (!animationsEnabled()) this._tickSpring(0, false);
        this._syncTimeline();
    }

    _syncTimeline() {
        if (!this._panel?.mapped || !(this._springActive || this._scrollMode || this._filterTarget !== null)) {
            this._timeline?.stop();
            return;
        }
        if (!this._timeline) {
            this._timeline = new Clutter.Timeline({ actor: this._panel, duration: 60000, repeat_count: -1 });
            this._frameId = this._timeline.connect('new-frame', timeline => {
                const dt = Math.min(0.05, timeline.get_delta() / 1000);
                const animate = animationsEnabled();
                if (this._springActive) this._tickSpring(dt, animate);
                if (this._scrollMode) this._tickScroll(dt, animate);
                if (this._filterTarget !== null && !this._stepAdjustment(
                    this._filterScroll.hadjustment, 3, this._filterTarget, dt, animate))
                    this._filterTarget = null;
                if (!this._springActive && !this._scrollMode && this._filterTarget === null)
                    this._timeline?.stop();
            });
        }
        if (!this._timeline.is_playing()) this._timeline.start();
    }

    _tickSpring(dt, animate) {
        // Drag dimming, opening and closing share the same opacity and velocity.
        const scale = this._open ? 1 : START_SCALE;
        const alpha = !this._open ? 0 : this._dragActive ? 105 / 255 : 1;
        const oldScale = this._pos[0];
        const oldOpacity = Math.round(this._pos[1] * 255);
        const scaling = animate && stepSpringArray(this._pos, this._vel, 0, scale,
            this._open ? OPEN_SCALE_OMEGA : CLOSE_SCALE_OMEGA, this._open ? 0.92 : 1, dt);
        const fading = animate && stepSpringArray(this._pos, this._vel, 1, alpha,
            this._open ? OPEN_ALPHA_OMEGA : CLOSE_ALPHA_OMEGA, this._open ? 0.94 : 1, dt);
        this._springActive = scaling || fading;
        if (!this._open && (!fading || this._pos[1] <= 0.015)) {
            this._finalizePanel();
            return;
        }
        if (!animate) {
            this._pos[0] = scale;
            this._pos[1] = alpha;
            this._vel[0] = this._vel[1] = 0;
        }
        if (oldScale !== this._pos[0]) this._panel.set_scale(this._pos[0], this._pos[0]);
        const opacity = clamp(Math.round(this._pos[1] * 255), 0, 255);
        if (opacity !== oldOpacity) this._panel.opacity = opacity;
    }

    _onFilterScroll(ev) {
        if (!this._open || this._hasOpenMenu) return Clutter.EVENT_STOP;
        const adj = this._filterScroll.hadjustment;
        const dir = ev.get_scroll_direction();
        if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = ev.get_scroll_delta();
            this._filterTarget = null;
            adj.value = clamp(adj.value + (Math.abs(dx) > Math.abs(dy) ? dx : dy) * 38,
                adj.lower, Math.max(adj.lower, adj.upper - adj.page_size));
        } else {
            const back = dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT;
            this._scrollBy(adj, back ? -72 : 72, true);
        }
        return Clutter.EVENT_STOP;
    }

    _onGridScroll(ev) {
        if (!this._open || this._hasOpenMenu || this._dragActive) return Clutter.EVENT_STOP;
        const adj = this._gridScroll.vadjustment;
        const dir = ev.get_scroll_direction();
        const max = adj.upper - adj.page_size;
        if (max <= adj.lower) return Clutter.EVENT_STOP;
        if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.DOWN) {
            this._scrollBy(adj, dir === Clutter.ScrollDirection.UP ? -WHEEL_STEP_PX : WHEEL_STEP_PX);
            return Clutter.EVENT_STOP;
        }
        if (dir !== Clutter.ScrollDirection.SMOOTH) return Clutter.EVENT_PROPAGATE;

        const [dx, dy] = ev.get_scroll_delta();
        if (Math.abs(dy) < 1e-4) {
            if (Math.abs(dx) < 1e-4) this._coast();
            return Clutter.EVENT_STOP;
        }
        if (this._scrollMode) this._cancelScroll();
        const prev = adj.value;
        const next = clamp(prev + dy * 38, adj.lower, max);
        adj.value = next;
        if (!animationsEnabled() || next === prev) {
            this._cancelScroll();
            return Clutter.EVENT_STOP;
        }

        // Time-weighted velocity keeps the coast similar across input sampling rates.
        const now = GLib.get_monotonic_time();
        const dt = this._smoothLastEvUs ? clamp((now - this._smoothLastEvUs) / 1e6, 0.001, 0.08) : 0.016;
        this._smoothLastEvUs = now;
        if (this._smoothEmaVel * dy < 0) this._smoothEmaVel = 0;
        this._smoothEmaVel += ((next - prev) / dt - this._smoothEmaVel) * -Math.expm1(-dt / 0.027);
        if (!this._timers.has('touchpad-coast')) this._armCoast(COAST_DELAY_MS);
        return Clutter.EVENT_STOP;
    }

    _scrollBy(adj, delta, filter = false) {
        const pending = filter ? this._filterTarget : this._scrollMode === 'wheel' ? this._scrollTarget : null;
        const current = adj.value;
        // Reversal cancels queued wheel travel. Repeated steps in one direction accumulate.
        const base = pending !== null && (pending - current) * delta > 0 ? pending : current;
        this._scrollTo(adj, base + delta, filter);
    }

    _scrollTo(adj, destination, filter = false) {
        const index = filter ? 3 : 2;
        const target = clamp(destination, adj.lower, Math.max(adj.lower, adj.upper - adj.page_size));
        const current = adj.value;
        if (filter) {
            if (this._filterTarget === null) this._vel[index] = 0;
            this._filterTarget = null;
        } else if (this._scrollMode !== 'wheel') {
            this._cancelScroll();
        }
        if (!animationsEnabled() || Math.abs(target - current) < 0.25) {
            if (!filter) this._cancelScroll();
            adj.value = target;
            return;
        }
        if (this._vel[index] * (target - current) < 0) this._vel[index] = 0;
        this._pos[index] = current;
        if (filter) this._filterTarget = target;
        else {
            this._scrollTarget = target;
            this._scrollMode = 'wheel';
        }
        this._syncTimeline();
    }

    _stepAdjustment(adj, index, destination, dt, animate) {
        const target = clamp(destination, adj.lower, Math.max(adj.lower, adj.upper - adj.page_size));
        const moving = animate && stepSpringArray(this._pos, this._vel, index, target,
            WHEEL_SPRING_OMEGA, 1, dt, 0.15, 2);
        adj.value = moving ? this._pos[index] : target;
        return moving;
    }

    // Share one fallback deadline across touchpad events when drivers omit gesture-end.
    _armCoast(delay) {
        this._timers.addOnce(Math.ceil(delay), () => {
            const remaining = COAST_DELAY_MS - (GLib.get_monotonic_time() - this._smoothLastEvUs) / 1000;
            if (remaining > 0) this._armCoast(remaining);
            else this._coast();
        }, 'touchpad-coast');
    }

    _coast() {
        if (!this._smoothLastEvUs) return;
        const velocity = this._smoothEmaVel;
        this._cancelScroll();
        if (!this._open || !animationsEnabled() || Math.abs(velocity) < 40) return;
        this._vel[2] = clamp(velocity, -3600, 3600);
        this._scrollMode = 'kinetic';
        this._syncTimeline();
    }

    _cancelScroll() {
        this._timers.cancel('touchpad-coast');
        this._smoothLastEvUs = this._smoothEmaVel = 0;
        this._scrollMode = null;
        this._vel[2] = 0;
    }

    _tickScroll(dt, animate) {
        const adj = this._gridScroll.vadjustment;
        if (this._scrollMode === 'wheel') {
            if (!this._stepAdjustment(adj, 2, this._scrollTarget, dt, animate)) this._cancelScroll();
            return;
        }
        if (!animate) return this._cancelScroll();
        if (!dt) return;
        const max = Math.max(adj.lower, adj.upper - adj.page_size);
        const decay = Math.exp(-KINETIC_FRICTION * dt);
        const distance = this._vel[2] * (1 - decay) / KINETIC_FRICTION;
        const next = clamp(adj.value + distance, adj.lower, max);
        adj.value = next;
        this._vel[2] *= decay;
        if (Math.abs(this._vel[2]) < 12 || next <= adj.lower || next >= max)
            this._cancelScroll();
    }

    _positionTileMenuAnchor(actor) {
        if (!actor) return null;
        if (!this._tileMenuAnchor) {
            this._tileMenuAnchor = new St.Widget({
                name: 'aquaLauncherMenuAnchor',
                reactive: false,
                opacity: 0,
                visible: false,
            });
            Main.uiGroup.add_child(this._tileMenuAnchor);
        }
        try {
            const [ax, ay] = actor.get_transformed_position();
            const [aw, ah] = actor.get_transformed_size();
            const rx = Math.round(ax);
            const ry = Math.round(ay);
            const rw = Math.max(1, Math.round(aw));
            const rh = Math.max(1, Math.round(ah));
            this._tileMenuAnchor.set_position(rx, ry);
            this._tileMenuAnchor.set_size(rw, rh);
            this._tileMenuAnchor.show();
            this._tileMenuAnchor.allocate(new Clutter.ActorBox({
                x1: rx, y1: ry, x2: rx + rw, y2: ry + rh,
            }));
            return { anchor: this._tileMenuAnchor, x: rx, y: ry, w: rw, h: rh };
        } catch {
            return { anchor: actor, x: 0, y: 0, w: 64, h: 64 };
        }
    }

    _openTileMenu(tile, entry) {
        this._closeMoreMenu();
        this._closeTileMenu();
        this._cancelScroll();
        if (!tile || !entry?.app) return;
        const cfg = this._getConfig();
        const mon = Main.layoutManager?.monitors?.[this._lastMonitorIndex] ?? Main.layoutManager?.primaryMonitor;
        const target = tile._iconWrap ?? tile;
        const info = this._positionTileMenuAnchor(target);
        // Open cleanly to the RIGHT side of the app icon (flip left only if near right monitor edge)
        const monRight = mon ? mon.x + mon.width - 8 : global.stage.width;
        const side = (info && (info.x + info.w + 210) <= monRight) ? St.Side.LEFT : St.Side.RIGHT;
        const menu = new PopupMenu.PopupMenu(info?.anchor ?? target, 0.5, side);
        this._tileMenu = menu;
        menu.actor.name = 'aquaMenu';
        menu.actor.add_style_class_name('aqua-menu');
        menu.actor.add_style_class_name(side === St.Side.LEFT ? 'aqua-menu-left' : 'aqua-menu-right');
        if (cfg.highContrast) menu.actor.add_style_class_name('aqua-high-contrast');
        styleMenuSurface(menu, cfg);

        menu.addAction(_('Open'), () => this._launch(entry));
        if (entry.app.can_open_new_window?.()) {
            menu.addAction(_('New Window'), () => {
                this.close();
                try { entry.app.open_new_window(-1); } catch (e) { logError(e, 'launcher new-window'); }
            });
        }

        const favs = AppFavorites.getAppFavorites();
        if (!cfg.layoutLocked && favs) {
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            const isPinned = favs.isFavorite(entry.id);
            const pinItem = menu.addAction(isPinned ? _('Remove from Dock') : _('Keep in Dock'), () => {
                try {
                    if (isPinned) favs.removeFavorite(entry.id);
                    else favs.addFavorite(entry.id);
                } catch (e) {
                    logError(e, 'launcher pin toggle');
                }
            });
            pinItem.setOrnament(isPinned ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
        }
        styleAquaMenuItems(menu);

        Main.uiGroup.add_child(menu.actor);
        menu.connect('open-state-changed', (_m, open) => {
            if (!open) {
                this._timers.addIdle(() => {
                    if (this._tileMenu === menu) this._closeTileMenu();
                }, undefined, 'close-tmenu');
            }
        });
        openPopupMenu(menu, animationsEnabled());
    }

    _closeTileMenu() {
        if (!this._tileMenu) return;
        const m = this._tileMenu;
        this._tileMenu = null;
        try { closePopupMenu(m, false); } catch {}
        try { m.destroy(); } catch {}
        this._tileMenuAnchor?.hide();
        if (this._open && (this._selRow >= 0 || this._selCol >= 0)) {
            this._selRow = -1;
            this._selCol = -1;
            this._updateSelection(false);
        }
    }

    _openMoreMenu() {
        this._closeTileMenu();
        this._closeMoreMenu();
        this._cancelScroll();
        if (!this._moreBtn) return;
        const cfg = this._getConfig();
        const raw = this._getSettingsRaw?.();
        const menu = new PopupMenu.PopupMenu(this._moreBtn, 0.5, St.Side.TOP);
        this._moreMenu = menu;
        menu.actor.name = 'aquaMenu';
        menu.actor.add_style_class_name('aqua-menu');
        menu.actor.add_style_class_name('aqua-menu-top');
        if (cfg.highContrast) menu.actor.add_style_class_name('aqua-high-contrast');
        styleMenuSurface(menu, cfg);

        const showSug = this._lastShowSuggestions !== false;
        const sugItem = menu.addAction(_('Show Suggestions'), () => {
            const next = !this._lastShowSuggestions;
            this._lastShowSuggestions = next;
            try { raw?.set_boolean('launcher-show-suggestions', next); } catch {}
            if (this._open) this._queueGrid();
        });
        sugItem.setOrnament(showSug ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction(_('Dock Settings…'), () => {
            this.close(true);
            this._onOpenPreferences?.();
        });
        styleAquaMenuItems(menu);

        Main.uiGroup.add_child(menu.actor);
        menu.connect('open-state-changed', (_m, open) => {
            if (!open) {
                this._timers.addIdle(() => {
                    if (this._moreMenu === menu) this._closeMoreMenu();
                }, undefined, 'close-mmenu');
            }
        });
        openPopupMenu(menu, animationsEnabled());
    }

    _closeMoreMenu() {
        if (!this._moreMenu) return;
        const m = this._moreMenu;
        this._moreMenu = null;
        try { closePopupMenu(m, false); } catch {}
        try { m.destroy(); } catch {}
    }

    // Drag-to-Dock Pinning Directly From Launchpad
    _beginTileDrag(pending, stageX, stageY) {
        const size = this._iconSize;
        const icon = pending.tile._iconWrap.child;
        const [x, y] = icon.get_transformed_position();
        this._removeReturningFlyer();
        const flyer = createDragFlyer(pending.entry.gicon, size, stageX, stageY, {x, y, w: size});

        this._cancelScroll();
        this._panel.reactive = false;

        // Reveal any autohidden docks so the user can drop directly onto the dock
        for (const dock of this._getDocks?.() ?? [])
            dock?.revealForExternalDrag?.();

        this._dragActive = {
            entry: pending.entry,
            flyer,
            tile: pending.tile,
            badge: null,
            dockHint: AppFavorites.getAppFavorites().isFavorite(pending.entry.id)
                ? _('↕ Move in Dock') : _('+ Pin to Dock'),
            openHint: _('↗ Open'),
            size,
            hoverDock: null,
            outsidePanel: false,
        };
        this._animatePanel();
        this._updateTileDrag(stageX, stageY);
    }

    _updateTileDrag(stageX, stageY) {
        const d = this._dragActive;
        if (!d) return;
        const cfg = this._getConfig();
        const half = d.size * 0.5;
        d.flyer.set_translation(Math.round(stageX - half), Math.round(stageY - half), 0);

        let matchedDock = null;
        for (const dock of this._getDocks?.() ?? []) {
            if (dock?.dragController?.previewExternalAppDrag?.(d.entry.app, stageX, stageY))
                matchedDock = dock;
        }
        d.hoverDock = matchedDock;
        const outsidePanel = !matchedDock && (!this._panel || !actorContainsPoint(this._panel, stageX, stageY));
        d.outsidePanel = outsidePanel;

        const text = matchedDock ? d.dockHint : outsidePanel && cfg.dragToOpen ? d.openHint : null;
        showDragBadge(d, text, stageX, stageY, cfg);
    }

    _removeReturningFlyer() {
        const flyer = this._returningFlyer;
        if (!flyer) return;
        this._returningFlyer = null;
        flyer.remove_all_transitions();
        flyer.destroy();
    }

    _returnToTile(d) {
        const {tile, flyer, size} = d;
        if (!this._open || !animationsEnabled() || !tile ||
            this._rows[tile._rowIndex]?.[tile._colIndex] !== tile || !tile.mapped) {
            flyer.destroy();
            return;
        }
        const icon = tile._iconWrap;
        const [x, y] = icon.get_transformed_position();
        const [w, h] = icon.get_transformed_size();
        const scale = this._iconSize / size;
        this._returningFlyer = flyer;
        flyer.ease({
            translation_x: x + (w - size) * 0.5,
            translation_y: y + (h - size) * 0.5,
            scale_x: scale, scale_y: scale, opacity: 0,
            duration: travelDurationMs(Math.hypot(x - flyer.translation_x, y - flyer.translation_y)),
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => this._removeReturningFlyer(),
        });
    }

    _dragOpenEntry(entry) {
        const app = entry?.app;
        if (!app) return;
        this.close();
        try {
            const wins = app.get_windows?.() ?? [];
            if (wins.length === 0) {
                app.activate();
            } else if (wins.every(w => w.minimized)) {
                for (const w of wins) w.unminimize();
                Main.activateWindow(wins[0]);
            } else if (app.can_open_new_window?.()) {
                app.open_new_window(-1);
            } else {
                Main.activateWindow(wins[0]);
            }
            hideOverviewSafe();
        } catch (e) {
            logError(e, `launcher dragOpen ${entry.id}`);
        }
    }

    _endTileDrag(stageX, stageY, commit) {
        this._cancelPress();
        const d = this._dragActive;
        this._dragActive = null;
        if (!d) return;

        const cfg = this._getConfig();
        const shouldDragOpen = Boolean(commit && !d.hoverDock && d.outsidePanel && cfg.dragToOpen);

        for (const dock of this._getDocks?.() ?? []) {
            dock?.dragController?.finishExternalAppDrag?.(
                d.entry.app, stageX, stageY, Boolean(commit && dock === d.hoverDock)
            );
            dock?.finishExternalDragReveal?.();
        }
        clearGlassBlur(d.badge);
        try { d.badge?.destroy(); } catch {}
        if (shouldDragOpen || (commit && d.hoverDock)) d.flyer.destroy();
        else this._returnToTile(d);

        if (shouldDragOpen) {
            this._dragOpenEntry(d.entry);
            return;
        }

        if (this._panel && this._open) {
            this._panel.reactive = true;
            this._animatePanel();
            this._focusSearchEntry();
        }
    }

    // Theme, Filters & Grid Rendering
    _applyTheme() {
        if (!this._panel) return;
        const cfg = this._getConfig();
        syncMotionStyle(this._panel);
        const dark = this._isDark();
        this._panel.remove_style_class_name(dark ? 'aqua-launcher-light' : 'aqua-launcher-dark');
        this._panel.add_style_class_name(dark ? 'aqua-launcher-dark' : 'aqua-launcher-light');
        if (cfg.highContrast) this._panel.add_style_class_name('aqua-high-contrast');
        else this._panel.remove_style_class_name('aqua-high-contrast');

        const blurOn = surfaceBlurFlags(cfg).launcher;
        const prevBlur = this._lastBlurOn;
        this._lastBlurOn = blurOn;
        setGlassBlur(this._panel, blurOn, true);
        if (!animationsEnabled()) {
            if (this._springActive) this._tickSpring(0, false);
            if (this._scrollMode) this._tickScroll(0, false);
            if (this._filterTarget !== null) {
                this._filterScroll.hadjustment.value = this._filterTarget;
                this._filterTarget = null;
            }
            this._cancelScroll();
            this._syncTimeline();
            this._stopGridMotion();
            this._removeReturningFlyer();
            settleDrag(this._dragActive);
        }
        if (prevBlur !== null && prevBlur !== blurOn && this._panel.get_parent() === Main.uiGroup) {
            this._stopGridMotion();
            Main.uiGroup.remove_child(this._panel);
            Main.uiGroup.add_child(this._panel);
            if (!this._dragActive) this._focusSearchEntry();
        }

        const raw = this._getSettingsRaw?.();
        const customText = raw?.get_user_value?.('launcher-text-color') !== null;
        const fg = cfg.highContrast
            ? '#ffffff'
            : (customText ? (cfg.launcherTextColor || 'rgba(255,255,255,0.95)')
                : (dark ? 'rgba(255,255,255,0.95)' : 'rgba(29,29,31,0.92)'));
        const radius = clamp(cfg.launcherRadius ?? 28, 0, 40);
        bindGlassStyle(this._panel, (_blurred, mode) => buildSurfaceStyle(mode, {
            highContrast: cfg.highContrast,
            blurOn,
            color: cfg.launcherBgColor,
            opacity: cfg.launcherBgOpacity,
            radius,
            borderColor: cfg.launcherBorderColor,
            borderWidth: cfg.launcherBorderWidth,
            textColor: fg,
        }));

        const textScale = cfg.interfaceTextScale ?? 1;
        this._fgColor = fg;
        this._entry?.set_style(`color: ${fg};${textScale > 1.01 ? ` font-size: ${(1.55 * textScale).toFixed(2)}em;` : ''}`);
        this._searchIcon?.queue_repaint();
        this._moreBtn?.set_style(`color: ${fg};`);
        this._syncActiveFilterPill();
    }

    _render() {
        this._renderFilters();
        this._renderGrid(0);
    }

    _syncActiveFilterPill() {
        const cfg = this._getConfig();
        const raw = this._getSettingsRaw?.();
        const hasCustomPill = raw?.get_user_value?.('launcher-pill-color') !== null ||
            raw?.get_user_value?.('launcher-pill-opacity') !== null;
        const pillOpacity = clamp(cfg?.launcherPillOpacity ?? 0.14, 0, 1);
        const pillBg = pillOpacity <= 0.004
            ? 'transparent'
            : applyAlpha(cfg?.launcherPillColor || 'rgb(255,255,255)', pillOpacity);
        const inactiveStyle = cfg?.highContrast || !hasCustomPill
            ? ''
            : `background-color: ${pillBg};`;
        for (const [cat, btn] of this._filterButtons) {
            const active = cat === this._category;
            if (active) btn.add_style_class_name('aqua-launcher-pill-active');
            else btn.remove_style_class_name('aqua-launcher-pill-active');
            btn._idleStyle = active ? '' : inactiveStyle;
            btn.set_style(btn.hover ? '' : btn._idleStyle);
        }
        const active = this._filterButtons.get(this._category);
        const adj = this._filterScroll?.hadjustment;
        if (active && adj?.page_size > 0)
            this._revealRange(adj, active.x, active.width, true);
    }

    _switchCategory(nextCat, forcedDir = 0) {
        if (!this._open || nextCat === this._category) return;
        if (this._mouseMovedSinceOpen) this._resetPointer();
        this._closeTileMenu();
        const prevIdx = Math.max(0, this._categories.indexOf(this._category));
        const nextIdx = Math.max(0, this._categories.indexOf(nextCat));
        const slideDir = forcedDir !== 0 ? forcedDir : (nextIdx >= prevIdx ? 1 : -1);
        this._category = nextCat;
        this._selRow = -1;
        this._selCol = -1;
        this._syncActiveFilterPill();
        this._focusSearchEntry();
        this._queueGrid(slideDir);
    }

    _cycleCategory(step) {
        if (!this._categories.length) return;
        const cur = Math.max(0, this._categories.indexOf(this._category));
        const next = (cur + step + this._categories.length) % this._categories.length;
        this._switchCategory(this._categories[next], step > 0 ? 1 : -1);
    }

    _renderFilters() {
        if (!this._filterBar) return;
        this._filterBar.destroy_all_children();
        this._filterButtons.clear();
        const catalog = this._ensureCatalog();
        const present = new Set(catalog.map(c => c.category));
        const cats = ['All', ...[...present].sort((a, b) => a.localeCompare(b))];
        this._categories = cats;
        if (!cats.includes(this._category)) this._category = 'All';

        for (const cat of cats) {
            const pillLbl = new St.Label({
                text: categoryLabel(cat),
                y_align: Clutter.ActorAlign.CENTER,
            });
            pillLbl.clutter_text.set_ellipsize(Pango.EllipsizeMode.NONE);
            pillLbl.clutter_text.set_line_wrap(false);
            const btn = new St.Button({
                child: pillLbl,
                can_focus: false,
                style_class: cat === this._category
                    ? 'aqua-launcher-pill aqua-launcher-pill-active'
                    : 'aqua-launcher-pill',
            });
            btn.connect('notify::hover', () => btn.set_style(btn.hover ? '' : btn._idleStyle));
            btn.connect('clicked', () => this._switchCategory(cat));
            this._filterBar.add_child(btn);
            this._filterButtons.set(cat, btn);
        }
        this._syncActiveFilterPill();
    }

    _queueGrid(slideDir = 0) {
        if (!this._open) return;
        if (this._pendingSlide === null)
            this._timers.addBeforeRedraw(() => this._flushGrid(), 'grid');
        this._pendingSlide = slideDir;
    }

    _cancelGrid() {
        this._pendingSlide = null;
        this._timers.cancel('grid');
    }

    _flushGrid() {
        if (this._pendingSlide !== null) this._renderGrid(this._pendingSlide);
    }

    _dropOutgoingGrid() {
        const grid = this._slidingOut;
        if (!grid) return;
        this._slidingOut = null;
        grid.remove_all_transitions();
        grid.destroy();
    }

    _stopGridMotion() {
        this._dropOutgoingGrid();
        for (const actor of [this._gridScroll, this._gridViewport]) {
            actor?.remove_all_transitions();
            if (!actor) continue;
            actor.translation_x = actor.translation_y = 0;
            actor.opacity = 255;
        }
        for (const row of this._rows) {
            for (const tile of row) {
                const icon = tile._iconWrap;
                icon.remove_all_transitions();
                icon.opacity = tile === this._dragPending?.tile ? 205 : 255;
                icon.translation_y = 0;
            }
        }
    }

    _slideGrid(from, to, direction) {
        const distance = Math.round(this._tileW * 0.36);
        this._slidingOut = from;
        from.reactive = false;
        const mode = Clutter.AnimationMode.EASE_OUT_CUBIC;
        from.ease({
            translation_x: -direction * distance, opacity: 0,
            duration: 80 + Math.round(75 * from.opacity / 255), mode,
            onComplete: () => {
                if (this._slidingOut === from) this._dropOutgoingGrid();
            },
        });
        if (!to.get_parent()) {
            to.translation_x = direction * distance;
            to.opacity = 0;
            this._gridViewport.add_child(to);
        } else {
            this._gridViewport.set_child_above_sibling(to, from);
        }
        to.reactive = true;
        to.ease({
            translation_x: 0, opacity: 255,
            duration: 85 + Math.round(100 * (1 - to.opacity / 255)), mode,
        });
    }

    _renderGrid(slideDir = 0) {
        if (!this._gridViewport) return;
        this._cancelGrid();
        this._cancelScroll();
        this._cancelPress();
        const selectedId = this._selRow >= 0 ? this._selectedTile?._entry.id : null;
        this._selRow = this._selCol = -1;
        this._updateSelection(false);

        let outgoing = this._gridScroll;
        const animateSlide = slideDir !== 0 && animationsEnabled() && outgoing?.mapped;
        const textScale = this._getConfig().interfaceTextScale ?? 1;
        const reusable = new Map();
        outgoing?.remove_all_transitions();

        // Rapid Tab reversals can return directly to the still-visible previous
        // grid, including its scroll position, without rebuilding the tile actors.
        const previous = this._slidingOut;
        if (animateSlide && previous && previous._query === this._query &&
            this._textScale === textScale && previous._category === this._category) {
            this._slidingOut = null;
            previous.remove_all_transitions();
            this._gridScroll = previous;
            this._gridHost = previous._host;
            this._rows = previous._rows;
            this._slideGrid(outgoing, previous, slideDir);
            return;
        }
        if (animateSlide && previous && previous.opacity > outgoing.opacity) {
            this._slidingOut = null;
            previous.remove_all_transitions();
            outgoing.destroy();
            outgoing = previous;
        } else {
            this._dropOutgoingGrid();
        }
        if (!animateSlide && this._textScale === textScale) {
            // Reuse only this grid's surviving tiles. A fresh catalog uses new entry objects.
            for (const row of this._rows)
                for (const tile of row) reusable.set(tile._entry, tile);
        }
        this._textScale = textScale;
        const gridScroll = new St.ScrollView({
            style_class: 'aqua-launcher-grid-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            enable_mouse_scrolling: false,
            x_expand: true,
            y_expand: true,
        });
        gridScroll.connect('scroll-event', (_a, ev) => this._onGridScroll(ev));

        const gridHost = new St.BoxLayout({
            style_class: 'aqua-launcher-grid-host',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        const sidePad = this._padX + Math.floor((this._innerW - this._gridInnerW) * 0.5);
        gridHost.set_style(`padding: 8px ${sidePad}px 6px ${sidePad}px;`);
        gridHost.get_layout_manager().set_spacing(this._rowGap);
        gridScroll.set_child(gridHost);

        this._gridScroll = gridScroll;
        this._gridHost = gridScroll._host = gridHost;
        this._rows = gridScroll._rows = [];
        gridScroll._query = this._query;
        gridScroll._category = this._category;

        const catalog = this._ensureCatalog();
        const fontCss = textScale > 1.01 ? `font-size: ${(0.86 * textScale).toFixed(2)}em; ` : '';

        if (!this._query && this._category === 'All') {
            const showSug = this._lastShowSuggestions !== false;
            const suggestions = showSug ? this._buildSuggestions(catalog) : [];
            if (suggestions.length > 0) {
                const suggestedIds = new Set(suggestions.map(s => s.id));
                const rest = catalog.filter(item => !suggestedIds.has(item.id));
                this._appendRows(suggestions, fontCss, reusable);
                if (rest.length > 0) {
                    const otherHdr = new St.Label({
                        text: _('Other'),
                        style_class: 'aqua-launcher-section-title aqua-launcher-section-gap',
                    });
                    otherHdr.set_style(`padding-left: ${Math.max(0, this._padX - sidePad)}px;`);
                    gridHost.add_child(otherHdr);
                    this._appendRows(rest, fontCss, reusable);
                }
            } else {
                this._appendRows(catalog, fontCss, reusable);
            }
        } else {
            const filtered = [];
            for (const item of catalog) {
                if (this._category !== 'All' && item.category !== this._category) continue;
                const score = scoreAppMatch(item, this._query);
                if (score > 0) filtered.push({ item, score });
            }
            // The catalog is already alphabetized. Stable sorting keeps ties in that order.
            if (this._query) filtered.sort((a, b) => b.score - a.score);
            if (filtered.length === 0) {
                gridHost.add_child(new St.Label({
                    text: _('No Applications Found'),
                    style_class: 'aqua-launcher-empty',
                    x_align: Clutter.ActorAlign.CENTER,
                }));
            } else {
                this._appendRows(filtered.map(f => f.item), fontCss, reusable);
            }
        }

        if (animateSlide) {
            this._slideGrid(outgoing, gridScroll, slideDir);
        } else {
            // Animate the search boundary once. Keystrokes within a search
            // update the results immediately, without restarting the entrance.
            if (outgoing?.mapped && Boolean(outgoing._query) !== Boolean(this._query) && animationsEnabled()) {
                const view = this._gridViewport;
                view.remove_all_transitions();
                view.translation_y = this._query ? 6 : -6;
                view.opacity = 210;
                view.ease({translation_y: 0, opacity: 255, duration: 130,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
            }
            outgoing?.destroy();
            this._gridViewport.add_child(gridScroll);
        }

        // Resizing can change the column count. Keep Enter bound to the same app.
        if (selectedId) {
            for (const row of this._rows) {
                const tile = row.find(t => t._entry.id === selectedId);
                if (tile) {
                    this._selectTile(tile);
                    this._scrollTileIntoView(tile);
                    break;
                }
            }
        }
    }

    _appendRows(items, fontCss, reusable) {
        const cols = this._cols;
        for (let i = 0; i < items.length; i += cols) {
            const rowBox = new St.BoxLayout({
                style_class: 'aqua-launcher-row',
                orientation: Clutter.Orientation.HORIZONTAL,
            });
            rowBox.get_layout_manager().set_spacing(this._colGap);
            const rowTiles = [];
            const rowIndex = this._rows.length;

            for (let c = 0; c < cols && (i + c) < items.length; c++) {
                const entry = items[i + c];
                let tile = reusable.get(entry);
                if (tile) {
                    reusable.delete(entry);
                    tile.get_parent().remove_child(tile);
                } else {
                    tile = this._createTile(entry, fontCss);
                }
                tile._rowIndex = rowIndex;
                tile._colIndex = c;
                rowBox.add_child(tile);
                rowTiles.push(tile);
            }
            this._rows.push(rowTiles);
            this._gridHost.add_child(rowBox);
        }
    }

    _createTile(entry, fontCss) {
        const tileW = this._tileW;
        const iconSize = this._iconSize;
        const wrapPad = this._wrapPad;
        const tile = new St.BoxLayout({
            style_class: 'aqua-launcher-tile',
            accessible_name: entry.name,
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            track_hover: false,
            width: tileW,
            x_align: Clutter.ActorAlign.CENTER,
        });
        tile.get_layout_manager().set_spacing(this._iconLabelGap);
        const iconWrap = new St.Bin({
            style_class: 'aqua-launcher-icon-wrap',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: createIcon({
                gicon: entry.gicon,
                icon_size: iconSize,
                style_class: 'aqua-launcher-tile-icon',
                x_align: Clutter.ActorAlign.CENTER,
            }),
        });
        iconWrap.set_style(`padding: ${wrapPad}px;`);
        iconWrap.set_pivot_point(0.5, 0.5);
        tile.add_child(iconWrap);
        tile._iconWrap = iconWrap;
        const lbl = new St.Label({
            text: entry.name,
            style_class: 'aqua-launcher-tile-label',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
            height: this._labelH,
            clip_to_allocation: true,
        });
        lbl.clutter_text.set_single_line_mode(true);
        lbl.clutter_text.set_line_wrap(false);
        lbl.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        lbl.clutter_text.set_line_alignment(Pango.Alignment.CENTER);
        lbl.set_style(`${fontCss}width: ${Math.max(48, tileW - 4)}px;`);
        tile.add_child(lbl);
        tile._entry = entry;

        tile.connect('enter-event', () => {
            if (this._open && this._mouseMovedSinceOpen && !this._dragActive && !this._dragPending && !this._hasOpenMenu)
                this._selectTile(tile);
            return Clutter.EVENT_PROPAGATE;
        });
        tile.connect('leave-event', () => {
            if (this._mouseMovedSinceOpen && !this._hasOpenMenu && !this._dragPending && this._selectedTile === tile) {
                this._selRow = this._selCol = -1;
                this._updateSelection(false);
            }
            return Clutter.EVENT_PROPAGATE;
        });
        tile.connect('button-press-event', (_t, ev) => {
            if (!this._open || this._hasOpenMenu || this._dragActive || this._rows[tile._rowIndex]?.[tile._colIndex] !== tile)
                return Clutter.EVENT_STOP;
            const btn = ev.get_button();
            if (btn === Clutter.BUTTON_SECONDARY) {
                this._cancelPress();
                this._selectTile(tile);
                this._openTileMenu(tile, entry);
                return Clutter.EVENT_STOP;
            }
            if (btn === Clutter.BUTTON_PRIMARY) {
                const [startX, startY] = ev.get_coords();
                this._cancelScroll();
                this._selectTile(tile);
                this._dragPending = { entry, tile, startX, startY };
                this._highlightTile(tile, true, true);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        return tile;
    }

    _selectTile(tile) {
        if (this._selectedTile === tile || this._rows[tile._rowIndex]?.[tile._colIndex] !== tile) return;
        this._selRow = tile._rowIndex;
        this._selCol = tile._colIndex;
        this._updateSelection(false);
    }

    _cancelPress() {
        const pending = this._dragPending;
        this._dragPending = null;
        if (pending) this._highlightTile(pending.tile, pending.tile === this._selectedTile);
        return pending;
    }

    _highlightTile(tile, selected, pressed = false) {
        const icon = tile._iconWrap;
        if (selected) icon.add_style_class_name('aqua-launcher-icon-selected');
        else icon.remove_style_class_name('aqua-launcher-icon-selected');
        const animate = icon.mapped && animationsEnabled();
        icon.ease({
            translation_y: selected && !pressed && animate ? -2 : 0,
            opacity: pressed ? 205 : 255,
            duration: animate ? (pressed ? 65 : 115) : 0,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    _revealRange(adj, start, length, filter = false) {
        const goal = filter ? this._filterTarget : this._scrollMode === 'wheel' ? this._scrollTarget : null;
        const offset = goal ?? adj.value;
        if (start - 10 < offset) this._scrollTo(adj, start - 10, filter);
        else if (start + length + 10 > offset + adj.page_size)
            this._scrollTo(adj, start + length + 10 - adj.page_size, filter);
    }

    _scrollTileIntoView(tile) {
        const adj = this._gridScroll.vadjustment;
        if (this._scrollMode !== 'wheel') this._cancelScroll();
        if (adj.page_size <= 0 || !tile.has_allocation()) {
            // A new result grid gets its first allocation after keyboard dispatch.
            this._timers.addIdle(() => {
                if (this._selectedTile === tile && tile.mapped && tile.has_allocation() && adj.page_size > 0)
                    this._scrollTileIntoView(tile);
            }, undefined, 'reveal-tile');
            return;
        }
        this._revealRange(adj, tile.get_parent().y + tile.y, tile.height);
    }

    _updateSelection(scrollIntoView = false) {
        if (scrollIntoView && this._mouseMovedSinceOpen) this._resetPointer();
        let tile = null;
        if (this._rows.length && this._selRow >= 0 && this._selCol >= 0) {
            this._selRow = Math.min(this._selRow, this._rows.length - 1);
            const row = this._rows[this._selRow];
            this._selCol = Math.min(this._selCol, row.length - 1);
            tile = row[this._selCol];
        }
        if (this._selectedTile !== tile) {
            if (this._selectedTile) this._highlightTile(this._selectedTile, false);
            this._selectedTile = tile;
            if (tile) this._highlightTile(tile, true);
        }
        if (scrollIntoView && tile) this._scrollTileIntoView(tile);
    }

    _launch(entry) {
        if (!entry?.app) return;
        this.close();
        try {
            entry.app.activate();
            hideOverviewSafe();
        } catch (e) {
            logError(e, `launcher activate ${entry.id}`);
        }
    }

    _attachStageCapture() {
        if (this._captureId) return;
        this._captureId = global.stage.connect('captured-event', (_s, ev) => {
            if (!this._open) return Clutter.EVENT_PROPAGATE;
            const type = ev.type();

            if (type === Clutter.EventType.SCROLL && this._hasOpenMenu)
                return Clutter.EVENT_STOP;

            if (type === Clutter.EventType.ENTER && this._hasOpenMenu) {
                const activeMenu = this._tileMenu?.isOpen ? this._tileMenu : this._moreMenu;
                const menuBox = activeMenu?.box ?? activeMenu?.actor;
                const src = eventTargetActor(ev);
                if (!(src && menuBox?.contains(src)))
                    return Clutter.EVENT_STOP;
                return Clutter.EVENT_PROPAGATE;
            }

            if (type === Clutter.EventType.MOTION) {
                if (this._mouseMovedSinceOpen && !this._dragPending && !this._dragActive)
                    return Clutter.EVENT_PROPAGATE;
                const [mx, my] = ev.get_coords();
                if (!this._mouseMovedSinceOpen &&
                    (!Number.isFinite(this._openMouseX) || Math.hypot(mx - this._openMouseX, my - this._openMouseY) >= 3)) {
                    this._mouseMovedSinceOpen = true;
                    if (!this._hasOpenMenu && !this._dragActive) {
                        let cur = eventTargetActor(ev);
                        while (cur && cur !== this._panel) {
                            if (cur._rowIndex !== undefined && cur._colIndex !== undefined) {
                                this._selectTile(cur);
                                break;
                            }
                            cur = cur.get_parent?.() ?? null;
                        }
                    }
                }

                if (this._hasOpenMenu)
                    return Clutter.EVENT_PROPAGATE;

                if (this._dragPending && !this._dragActive) {
                    if (Math.hypot(mx - this._dragPending.startX, my - this._dragPending.startY) >= DRAG_THRESHOLD_PX) {
                        const pending = this._cancelPress();
                        this._beginTileDrag(pending, mx, my);
                    }
                    return Clutter.EVENT_STOP;
                }
                if (this._dragActive) {
                    this._updateTileDrag(mx, my);
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            }

            if (type === Clutter.EventType.BUTTON_RELEASE) {
                if (this._swallowBtnInPanel && ev.get_button() === this._swallowBtnInPanel) {
                    this._swallowBtnInPanel = 0;
                    return Clutter.EVENT_STOP;
                }
                if ((this._dragActive || this._dragPending) && ev.get_button() !== Clutter.BUTTON_PRIMARY)
                    return Clutter.EVENT_STOP;
                if (this._dragActive) {
                    const [sx, sy] = ev.get_coords();
                    this._endTileDrag(sx, sy, true);
                    return Clutter.EVENT_STOP;
                }
                if (this._dragPending) {
                    this._launch(this._cancelPress().entry);
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            }

            if (type === Clutter.EventType.BUTTON_PRESS) {
                const [sx, sy] = ev.get_coords();
                const src = eventTargetActor(ev);

                // The first outside click dismisses the nested menu.
                if (this._hasOpenMenu) {
                    const activeMenu = this._tileMenu?.isOpen ? this._tileMenu : this._moreMenu;
                    const menuBox = activeMenu?.box ?? activeMenu?.actor;
                    const inMenu = (src && menuBox?.contains(src)) ||
                        actorContainsPoint(menuBox, sx, sy);
                    if (inMenu) return Clutter.EVENT_PROPAGATE;
                    this._closeTileMenu();
                    this._closeMoreMenu();
                    this._swallowBtnInPanel = ev.get_button();
                    return Clutter.EVENT_STOP;
                }

                if (this._panel && ((src && this._panel.contains(src)) || actorContainsPoint(this._panel, sx, sy)))
                    return Clutter.EVENT_PROPAGATE;

                // Consume the release so it cannot activate a window underneath.
                this._dismissSwallowingRelease(ev.get_button());
                return Clutter.EVENT_STOP;
            }

            if (type !== Clutter.EventType.KEY_PRESS) return Clutter.EVENT_PROPAGATE;

            const sym = ev.get_key_symbol();
            const state = ev.get_state();
            if (sym === Clutter.KEY_Super_L || sym === Clutter.KEY_Super_R) {
                if (this._getConfig()?.appsButtonAction === 'launcher')
                    return Clutter.EVENT_PROPAGATE;
                this.close(false);
                return Clutter.EVENT_PROPAGATE;
            }
            if (state & Clutter.ModifierType.MOD4_MASK) {
                // Super+<key> shortcut (e.g., Super+D, Super+L, Super+Tab)
                this.close(true);
                return Clutter.EVENT_PROPAGATE;
            }
            if (sym === Clutter.KEY_Escape) {
                if (this._dragActive || this._dragPending) {
                    this._endTileDrag(0, 0, false);
                    return Clutter.EVENT_STOP;
                }
                if (this._hasOpenMenu) {
                    this._closeTileMenu();
                    this._closeMoreMenu();
                    return Clutter.EVENT_STOP;
                }
                if (this._query) {
                    this._entry?.set_text('');
                    return Clutter.EVENT_STOP;
                }
                if (this._category !== 'All') {
                    this._switchCategory('All', -1);
                    return Clutter.EVENT_STOP;
                }
                this.close(false);
                return Clutter.EVENT_STOP;
            }
            if (this._hasOpenMenu) return Clutter.EVENT_PROPAGATE;
            if (this._dragActive || this._dragPending) return Clutter.EVENT_STOP;
            if (sym === Clutter.KEY_Tab || sym === Clutter.KEY_ISO_Left_Tab) {
                const backward = sym === Clutter.KEY_ISO_Left_Tab ||
                    Boolean(state & Clutter.ModifierType.SHIFT_MASK);
                this._cycleCategory(backward ? -1 : 1);
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_Page_Up || sym === Clutter.KEY_Page_Down) {
                this._flushGrid();
                const adj = this._gridScroll?.vadjustment;
                if (adj) {
                    const step = Math.max(160, Math.round(adj.page_size * 0.78));
                    this._scrollBy(adj, sym === Clutter.KEY_Page_Down ? step : -step);
                    return Clutter.EVENT_STOP;
                }
            }
            if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) {
                this._flushGrid();
                const row = this._selRow >= 0 ? this._selRow : 0;
                const col = this._selCol >= 0 ? this._selCol : 0;
                const tile = this._rows[row]?.[col];
                if (tile?._entry && (this._selRow >= 0 || this._query)) {
                    this._launch(tile._entry);
                    return Clutter.EVENT_STOP;
                }
            }
            if (sym === Clutter.KEY_Left || sym === Clutter.KEY_Right ||
                sym === Clutter.KEY_Up || sym === Clutter.KEY_Down) {
                this._flushGrid();
                if (this._rows.length === 0) return Clutter.EVENT_STOP;
                if (this._selRow < 0 || this._selCol < 0) {
                    this._selRow = 0;
                    this._selCol = 0;
                    this._updateSelection(true);
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_Left) {
                    if (this._selCol > 0) this._selCol--;
                    else if (this._selRow > 0) {
                        this._selRow--;
                        this._selCol = this._rows[this._selRow].length - 1;
                    }
                } else if (sym === Clutter.KEY_Right) {
                    const curLen = this._rows[this._selRow]?.length ?? 0;
                    if (this._selCol + 1 < curLen) this._selCol++;
                    else if (this._selRow + 1 < this._rows.length) {
                        this._selRow++;
                        this._selCol = 0;
                    }
                } else if (sym === Clutter.KEY_Up) {
                    if (this._selRow > 0) this._selRow--;
                } else if (sym === Clutter.KEY_Down) {
                    if (this._selRow + 1 < this._rows.length) this._selRow++;
                }
                this._updateSelection(true);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _dismissSwallowingRelease(button) {
        this.close(false, true);
        this._modal.swallowRelease(Main, button, () => this._open);
    }

    _detachStageCapture() {
        if (this._captureId) {
            try { global.stage.disconnect(this._captureId); } catch {}
            this._captureId = 0;
        }
    }

    _finalizePanel(reconcile = true) {
        this._endTileDrag(0, 0, false);
        this._closeTileMenu();
        this._closeMoreMenu();
        this._springActive = false;
        this._cancelScroll();
        if (this._timeline) {
            this._timeline.stop();
            this._timeline.disconnect(this._frameId);
            this._timeline.set_actor(null);
            this._timeline = null;
            this._frameId = 0;
        }
        this._timers.cancel('close-panel');
        this._timers.cancel('reveal-tile');
        this._removeReturningFlyer();
        const panel = this._panel;
        this._panel = null;
        this._headerBox = null;
        this._searchRow = null;
        this._searchIcon = null;
        this._entry = null;
        this._moreBtn = null;
        this._filterScroll = null;
        this._gridViewport = null;
        this._gridScroll = null;
        this._gridHost = null;
        this._filterBar = null;
        this._filterButtons.clear();
        this._dropOutgoingGrid();
        this._rows = [];
        this._selectedTile = null;
        this._lastBlurOn = null;
        if (panel) {
            panel.remove_all_transitions();
            clearGlassBlur(panel);
            try { panel.destroy(); } catch {}
        }
        if (reconcile && !this._open) {
            for (const d of this._getDocks?.() ?? [])
                d.reconcilePointer?.();
        }
    }

    close(immediate = false, keepModal = false) {
        if (!this._open && !this._panel) return;
        this._open = false;
        this._swallowBtnInPanel = 0;
        this._endTileDrag(0, 0, false);
        this._closeTileMenu();
        this._closeMoreMenu();
        this._cancelGrid();
        this._cancelScroll();
        this._filterTarget = null;
        this._detachStageCapture();
        if (!keepModal) {
            this._modal.cancelSwallow(Main, false);
            this._modal.pop(Main);
            for (const d of this._getDocks?.() ?? [])
                d.reconcilePointer?.();
        }
        if (!this._panel) return;
        if (immediate || !animationsEnabled() || !this._panel.mapped) {
            this._finalizePanel();
            return;
        }
        this._panel.reactive = false;
        this._timers.addOnce(650, () => this._finalizePanel(), 'close-panel');
        this._animatePanel();
    }

    destroy() {
        this._modal.destroy(Main);
        this.close(true);
        this._timers.removeAll();
        this._signals.disconnectAll();
        if (this._tileMenuAnchor) {
            try { this._tileMenuAnchor.destroy(); } catch {}
            this._tileMenuAnchor = null;
        }
        this._catalog = null;
        this._ifaceSettings = null;
        this._getConfig = null;
        this._getDocks = null;
        this._getSettingsRaw = null;
        this._onOpenPreferences = null;
    }
}
