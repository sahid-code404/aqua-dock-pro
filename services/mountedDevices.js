// Mounted device discovery, classification, stable IDs, and async eject/unmount.
// Uses only Gio/GLib so both Shell runtime and GTK4 Preferences share one implementation.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const VIRTUAL_SCHEMES = new Set([
    'burn', 'computer', 'network', 'recent', 'search', 'starred', 'trash',
]);
const REMOVABLE_SCHEMES = new Set(['afc', 'gphoto2', 'mtp']);

export function stableDeviceId(mount) {
    if (!mount) return '';
    try {
        const mUuid = mount.get_uuid?.();
        if (mUuid) return `mount:${mUuid}`;
    } catch {}
    const vol = mount.get_volume?.() ?? null;
    if (vol) {
        try {
            const vUuid = vol.get_uuid?.() || vol.get_identifier?.('uuid');
            if (vUuid) return `volume:${vUuid}`;
        } catch {}
        try {
            const nfs = vol.get_identifier?.('nfs-mount');
            if (nfs) return `nfs:${nfs}`;
        } catch {}
        try {
            const dev = vol.get_identifier?.('unix-device');
            if (dev) return `device:${dev}`;
        } catch {}
        try {
            const act = vol.get_activation_root?.()?.get_uri?.();
            if (act) return `activation:${act}`;
        } catch {}
    }
    try {
        const uri = mount.get_root?.()?.get_uri?.() || mount.get_default_location?.()?.get_uri?.();
        if (uri) return `uri:${uri}`;
    } catch {}
    return '';
}

function classifyMount(mount) {
    if (!mount) return null;
    try {
        if (mount.is_shadowed?.()) return null;
    } catch {}

    let root = null;
    try { root = mount.get_default_location?.() ?? mount.get_root?.(); } catch {}
    const uri = root?.get_uri?.() ?? '';
    if (!uri) return null;

    const scheme = (uri.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/)?.[1] ?? '').toLowerCase();
    if (!scheme || VIRTUAL_SCHEMES.has(scheme)) return null;

    const vol = mount.get_volume?.() ?? null;
    const drive = mount.get_drive?.() ?? vol?.get_drive?.() ?? null;
    const canEject = Boolean(mount.can_eject?.() || vol?.can_eject?.() || drive?.can_eject?.());
    const canUnmount = Boolean(mount.can_unmount?.());
    const isRemovableDrive = Boolean(
        drive?.is_removable?.() || drive?.is_media_removable?.() ||
        canEject || REMOVABLE_SCHEMES.has(scheme)
    );

    let category;
    if (isRemovableDrive) category = 'removable';
    else if (scheme !== 'file') category = 'network';
    else category = 'fixed';

    const deviceId = stableDeviceId(mount) || `uri:${uri}`;
    return {
        mount,
        volume: vol,
        drive,
        deviceId,
        uri,
        name: mount.get_name?.() || uri,
        gicon: mount.get_icon?.() ?? vol?.get_icon?.() ?? null,
        category,
        canEject,
        canUnmount,
    };
}

export function buildMountedDeviceEntries(mounts, {
    showMountedDevices = true,
    showRemovableDevices = true,
    showNetworkDevices = true,
    showFixedDevices = false,
    hiddenMountedDevices = [],
    includeHidden = false,
} = {}) {
    if (!showMountedDevices && !includeHidden) return [];
    const hidden = new Set(hiddenMountedDevices ?? []);
    const seen = new Map();
    const out = [];

    for (const mount of mounts ?? []) {
        const info = classifyMount(mount);
        if (!info) continue;
        if (info.category === 'removable' && !showRemovableDevices) continue;
        if (info.category === 'network' && !showNetworkDevices) continue;
        if (info.category === 'fixed' && !showFixedDevices) continue;
        const isHidden = hidden.has(info.deviceId);
        if (isHidden && !includeHidden) continue;

        const count = seen.get(info.deviceId) ?? 0;
        seen.set(info.deviceId, count + 1);
        out.push({
            ...info,
            hidden: isHidden,
            kind: 'mount',
            key: `mount:${info.deviceId}:${info.uri}:${count}`,
        });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
}

const activeOperations = new Map();

export function cancelMountedDeviceOperations() {
    for (const cancellable of activeOperations.values()) cancellable.cancel();
    activeOperations.clear();
}

export function ejectMountedDevice(entry, onDone) {
    return runOperation(entry, true, onDone);
}

export function unmountMountedDevice(entry, onDone) {
    return runOperation(entry, false, onDone);
}

function runOperation(entry, eject, onDone) {
    const mount = entry?.mount ?? entry?.volume ?? entry?.drive;
    if (!mount || activeOperations.has(mount)) {
        onDone?.({ ok: false, busy: true, error: null });
        return null;
    }
    const cancellable = new Gio.Cancellable();
    activeOperations.set(mount, cancellable);
    const finish = (error = null) => {
        // A callback from a cancelled operation may arrive after re-enabling.
        if (activeOperations.get(mount) !== cancellable) return;
        activeOperations.delete(mount);
        if (!cancellable.is_cancelled()) onDone?.({ ok: !error, busy: false, error });
    };
    const complete = (target, result) => {
        try {
            if (eject) target.eject_with_operation_finish(result);
            else target.unmount_with_operation_finish(result);
        } catch (error) {
            finish(error);
            return;
        }
        finish();
    };
    try {
        const flags = Gio.MountUnmountFlags.NONE;
        if (eject) {
            const target = [entry.mount, entry.volume, entry.drive].find(item => item?.can_eject?.());
            if (!target) throw new Error('Device cannot be ejected');
            target.eject_with_operation(flags, null, cancellable, complete);
        } else {
            mount.unmount_with_operation(flags, null, cancellable, complete);
        }
    } catch (error) {
        finish(error);
    }
    return cancellable;
}

/**
 * Shared Gio.VolumeMonitor event store (used by both Shell runtime and GTK4 Prefs).
 */
export class MountedDeviceStore {
    constructor(onChange) {
        this._onChange = onChange;
        this._monitor = null;
        this._signalIds = [];
        this._idleId = 0;
        this._cached = null;
        try {
            this._monitor = Gio.VolumeMonitor.get();
            const schedule = () => this._scheduleRefresh();
            for (const sig of [
                'mount-added', 'mount-changed', 'mount-removed',
                'volume-added', 'volume-changed', 'volume-removed',
                'drive-connected', 'drive-changed', 'drive-disconnected',
            ]) {
                this._signalIds.push(this._monitor.connect(sig, schedule));
            }
            this._mounts = this._monitor.get_mounts() ?? [];
        } catch {
            this._mounts = [];
        }
    }

    _scheduleRefresh() {
        if (this._idleId) return;
        this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._idleId = 0;
            try { this._mounts = this._monitor?.get_mounts() ?? []; }
            catch { this._mounts = []; }
            this._cached = null;
            this._onChange?.();
            return GLib.SOURCE_REMOVE;
        });
    }

    getEntries(options) {
        // SettingsStore issues a new config object on each settings change.
        if (this._cached && this._cached.options === options) return this._cached.entries;
        const entries = buildMountedDeviceEntries(this._mounts, options);
        this._cached = { options, entries };
        return entries;
    }

    destroy() {
        if (this._idleId) { GLib.source_remove(this._idleId); this._idleId = 0; }
        if (this._monitor) {
            for (const id of this._signalIds) {
                try { this._monitor.disconnect(id); } catch {}
            }
            this._signalIds = [];
            this._monitor = null;
        }
        this._mounts = [];
        this._cached = null;
        this._onChange = null;
    }
}
