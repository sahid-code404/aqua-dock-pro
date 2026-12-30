// Combine MessageTray notifications with Unity LauncherEntry badges and urgency.

import Gio from 'gi://Gio';
import { SignalGroup } from '../core/utils.js';
import {
    messageTray,
    messageTraySources,
    notificationSourceApp,
} from '../compat/shell.js';

const UNITY_IFACE = 'com.canonical.Unity.LauncherEntry';

function normalizeDesktopId(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let id = raw.trim();
    if (id.startsWith('application://')) id = id.slice('application://'.length);
    id = id.replace(/^\/+/, '');
    if (!id || id === 'generic') return '';
    return id.endsWith('.desktop') ? id : `${id}.desktop`;
}

export class NotificationService {
    constructor(onChange, onUrgent = null) {
        this._onChange = onChange;
        this._onUrgent = onUrgent;
        this._signals = new SignalGroup();
        this._sources = new Map();
        this._senders = new Map();
        this._merged = new Map();
        this._unitySubId = 0;

        const tray = messageTray();
        this._signals.connect(tray, 'source-added', (_tray, source) => this._trackSource(source));
        this._signals.connect(tray, 'source-removed', (_tray, source) => this._untrackSource(source));
        for (const source of messageTraySources() ?? []) this._trackSource(source, false);
        this._rebuildMerged(false);

        try {
            this._unitySubId = Gio.DBus.session.signal_subscribe(
                null, UNITY_IFACE, 'Update', null, null, Gio.DBusSignalFlags.NONE,
                (_bus, sender, _path, _iface, _sig, params) => this._onUnityUpdate(sender, params)
            );
        } catch {}
    }

    getCount(appId) {
        return this._merged.get(appId) ?? 0;
    }

    _trackSource(source, emit = true) {
        if (!source || this._sources.has(source)) return;
        const entry = { signals: new SignalGroup(), appId: '', count: 0 };
        this._sources.set(source, entry);
        const update = () => {
            const appId = notificationSourceApp(source)?.get_id?.() || normalizeDesktopId(source.policy?.id);
            const count = Math.max(0, Number(source.count ?? source.notifications?.length) || 0);
            if (entry.appId === appId && entry.count === count) return;
            entry.appId = appId;
            entry.count = count;
            if (emit) this._rebuildMerged();
        };
        for (const sig of ['notify::count', 'notification-added', 'notification-removed']) {
            try { entry.signals.connect(source, sig, update); } catch {}
        }
        try { entry.signals.connect(source, 'destroy', () => this._untrackSource(source)); } catch {}
        update();
        emit = true;
    }

    _untrackSource(source) {
        const entry = this._sources.get(source);
        if (!entry) return;
        entry.signals.disconnectAll();
        this._sources.delete(source);
        if (entry.count) this._rebuildMerged();
    }

    _onUnityUpdate(sender, params) {
        if (!sender || !this._unitySubId || params.get_type_string() !== '(sa{sv})') return;
        const [uri, props] = params.deepUnpack();
        // Progress-only updates can arrive many times a second during downloads.
        if (!('count' in props || 'count-visible' in props || 'urgent' in props)) return;
        const appId = normalizeDesktopId(uri);
        if (!appId) return;
        let owner = this._senders.get(sender);
        const prev = owner?.apps.get(appId);
        const count = Math.max(0, Number(props.count?.deepUnpack() ?? prev?.count) || 0);
        const visible = Boolean(props['count-visible']?.deepUnpack() ?? prev?.visible);
        const urgent = Boolean(props.urgent?.deepUnpack() ?? prev?.urgent);
        if (count === prev?.count && visible === prev.visible && urgent === prev.urgent) return;
        if (!count && !visible && !urgent) {
            if (!owner?.apps.delete(appId)) return;
            if (!owner.apps.size) this._clearSender(sender);
        } else {
            // Match only actual publishers, avoiding a session-wide NameOwnerChanged listener.
            if (!owner) {
                const watchId = Gio.bus_watch_name_on_connection(
                    Gio.DBus.session, sender, Gio.BusNameWatcherFlags.NONE, null,
                    () => this._clearSender(sender)
                );
                owner = { watchId, apps: new Map() };
                this._senders.set(sender, owner);
            }
            owner.apps.set(appId, { count, visible, urgent });
        }
        if ((visible ? count : 0) !== (prev?.visible ? prev.count : 0)) this._rebuildMerged();
        if (urgent && !prev?.urgent) this._onUrgent?.(appId);
    }

    _clearSender(sender) {
        const owner = this._senders.get(sender);
        if (!owner) return;
        this._senders.delete(sender);
        Gio.bus_unwatch_name(owner.watchId);
        if (owner.apps.size) this._rebuildMerged();
    }

    _rebuildMerged(emit = true) {
        const next = new Map();
        for (const { appId, count } of this._sources.values()) {
            if (appId && count > 0)
                next.set(appId, (next.get(appId) ?? 0) + count);
        }
        // Apps may publish to both channels. Keep the larger unread count.
        for (const { apps } of this._senders.values()) {
            for (const [appId, entry] of apps) {
                if (entry.visible && entry.count > (next.get(appId) ?? 0))
                    next.set(appId, entry.count);
            }
        }

        let changed = next.size !== this._merged.size;
        if (!changed) {
            for (const [id, count] of next) {
                if (this._merged.get(id) !== count) { changed = true; break; }
            }
        }
        if (!changed) return;
        this._merged = next;
        if (emit) this._onChange?.(next);
    }

    destroy() {
        this._signals.disconnectAll();
        for (const { signals } of this._sources.values()) signals.disconnectAll();
        this._sources.clear();
        if (this._unitySubId) {
            Gio.DBus.session.signal_unsubscribe(this._unitySubId);
            this._unitySubId = 0;
        }
        for (const { watchId } of this._senders.values()) Gio.bus_unwatch_name(watchId);
        this._senders.clear();
        this._merged.clear();
        this._onChange = null;
        this._onUrgent = null;
    }
}
