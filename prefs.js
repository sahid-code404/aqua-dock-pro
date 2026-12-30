// GTK 4 / Libadwaita Preferences entrypoint for AquaDockPro.
// Strictly isolated from GNOME Shell / Clutter / St / Meta APIs.

import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { bindTranslations, resetTranslations } from './core/i18n.js';
import { buildAllPages } from './prefs/pages.js';

export default class AquaDockProPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        bindTranslations(msg => this.gettext(msg), (s, p, n) => this.ngettext(s, p, n));

        const settings = this.getSettings();
        const cleanups = [];
        const cancellables = new Set();

        const ctx = {
            window,
            settings,
            metadata: this.metadata,
            addCleanup: fn => cleanups.push(fn),
            trackCancellable: c => {
                cancellables.add(c);
                return () => cancellables.delete(c);
            },
        };

        window.set_default_size(820, 740);
        window.set_search_enabled(true);

        for (const page of buildAllPages(ctx))
            window.add(page);

        let cleaned = false;
        const teardown = () => {
            if (cleaned) return;
            cleaned = true;
            for (const c of [...cancellables]) {
                try { c.cancel(); } catch {}
            }
            cancellables.clear();
            for (const fn of cleanups.splice(0)) {
                try { fn(); } catch {}
            }
            resetTranslations();
        };

        window.connect('close-request', () => {
            teardown();
            return false;
        });
        window.connect('destroy', teardown);
    }
}
