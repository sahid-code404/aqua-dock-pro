#!/usr/bin/env bash
# Run the packaged extension on an isolated bus, home directory and compositor.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
bms=blur-my-shell@aunetx
source_dir="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$bms"
export HOME="$work/home" XDG_CONFIG_HOME="$work/config" XDG_CACHE_HOME="$work/cache"
export XDG_RUNTIME_DIR="$work/runtime" XDG_STATE_HOME="$work/state" XDG_DATA_HOME="$work/data"
unset DISPLAY WAYLAND_DISPLAY XAUTHORITY DBUS_SESSION_BUS_ADDRESS SESSION_MANAGER XDG_SESSION_ID
export GTK_A11Y=none GSETTINGS_BACKEND=keyfile XDG_CURRENT_DESKTOP=GNOME LIBGL_ALWAYS_SOFTWARE=1
dock=aqua-dock-pro@shaque
probe=aqua-smoke@local
ext="$XDG_DATA_HOME/gnome-shell/extensions"
mkdir -p "$HOME/Downloads" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_RUNTIME_DIR" "$ext/$probe"
chmod 700 "$XDG_RUNTIME_DIR"
touch "$HOME/Downloads"/example-{1..5}.txt
mkdir -p "$XDG_DATA_HOME/applications"
cat > "$XDG_DATA_HOME/applications/aqua-test.desktop" <<'EOF'
[Desktop Entry]
Name=Aqua Test
Type=Application
Icon=org.gnome.Settings
Exec=true
EOF
gsettings set org.gnome.shell favorite-apps "['aqua-test.desktop']"
./scripts/package.sh "$work"
unzip -q "$work/$dock.shell-extension.zip" -d "$ext/$dock"
glib-compile-schemas --strict "$ext/$dock/schemas"
primary=1440x900@90
if [[ ${1:-} == --icons ]]; then
    primary=2880x1800@90
    cp tests/iconRendering.js "$ext/$probe/extension.js"
else
    cp tests/shellSmoke.js "$ext/$probe/extension.js"
fi
echo '{"uuid":"aqua-smoke@local","name":"AquaDockPro tests","description":"Local smoke tests","shell-version":["50","51"]}' > "$ext/$probe/metadata.json"
extensions="'$dock', '$probe'"
if [[ ${1:-} == --glass ]]; then
    cp -R "$source_dir" "$ext/$bms"
    glib-compile-schemas "$ext/$bms/schemas"
    popup=(gsettings --schemadir "$ext/$bms/schemas" set org.gnome.shell.extensions.blur-my-shell.popup)
    "${popup[@]}" blur true
    "${popup[@]}" pipeline-auto-mode false
    "${popup[@]}" pipeline pipeline_liquid_glass
    extensions="'$bms', $extensions"
fi
gsettings set org.gnome.shell enabled-extensions "[$extensions]"
gsettings set org.gnome.shell disable-user-extensions false
gsettings set org.gnome.desktop.interface enable-animations true
log="$work/shell.log"
if ! timeout -k 3 75 dbus-run-session -- gnome-shell --headless --wayland --no-x11 \
        --virtual-monitor "$primary" --virtual-monitor 1024x768@60 --force-animations >"$log" 2>&1 ||
    ! grep -q 'Aqua smoke passed' "$log" ||
    grep -Eq 'JS ERROR|Gjs-CRITICAL|Clutter-(WARNING|CRITICAL)|AquaDockPro \(' "$log"; then
    cat "$log" >&2
    exit 1
fi
grep 'Aqua smoke' "$log"
