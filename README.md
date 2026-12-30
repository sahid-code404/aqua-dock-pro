# AquaDockPro

A dock for GNOME Shell 50 and 51 with magnification, app search, live window previews and folder stacks. Each monitor can show a dock along the bottom, left or right edge.

## Appearance and motion

Enable blur in AquaDockPro and choose a popup pipeline in Blur My Shell to use its blur or Liquid Glass effect. The dock adopts the active effect without changing the other extension’s settings. With no matching effect, the dock uses its own translucent surface. High contrast switches off blur. The dock respects both the system animation setting and its own Reduce Motion option.

GNOME resolves each app icon from the active theme. At rest and after magnification settles, the dock requests the visible size and aligns the image to whole stage pixels. During zoom, the compositor transforms a larger texture to follow the pointer. Pressing an icon changes its opacity while preserving its size and outline. Small bitmap icons are limited by the artwork the theme provides.

## How it works

- A Clutter timeline follows each dock’s monitor. Damped springs use elapsed time and reusable numeric buffers. When the layout settles, only bouncing icons need transforms. The timeline stops between attention bursts.
- Layout fits whole pixels, including separators and gaps. Dragging moves the insertion point when the pointer crosses the next icon’s center by 8% of its width.
- The launcher reuses matching app tiles and shares a clock between opening and inertial scrolling.
- GNOME Shell signals drive app and window updates. Docks share window tracking and directory scans. Trash, Downloads and removable device watchers stop when their entries are disabled.
- The folder menu’s Copy action writes a file URI list to the clipboard. Copy Diagnostics in preferences writes a local report with version information and modified setting names. Neither action reads the clipboard.

## Build and check

Run from the project directory with GJS, GNOME Shell, GTK 4, libadwaita, GLib tools, Python 3 and gnome-extensions installed.

```bash
./scripts/validate.sh
./scripts/package.sh dist
```

The local suite checks schema compilation, imports, module syntax, layout, motion, lifecycle, services and preferences. To scan a temporary bundle as well, run `./scripts/validate.sh --shexli` with a version of [Shexli](https://gitlab.gnome.org/Infrastructure/extensions-web/-/tree/master/shexli) that supports Shell 51 on your PATH. It prints any manual review findings, including the folder clipboard action. GNOME reviewers decide approval.

## Isolated Shell tests

```bash
./scripts/test-shell.sh
./scripts/test-shell.sh --glass
./scripts/test-shell.sh --icons
```

These commands use a temporary home, private D-Bus session, two virtual monitors, software rendering and an isolated GNOME Shell instance. They require headless Wayland support, dbus-run-session and unzip. The second command copies a user installation of Blur My Shell with the Liquid Glass popup pipeline into the test profile.

The first two commands exercise two GTK windows, fullscreen, magnification on three edges, drag cancellation, keyboard focus, menu and tooltip reversals, window preview pages, folder views, app search and repeated enable and disable cycles. Set `AQUA_TEST_SOAK=1` on either command to check that both dock controllers and four shared services become collectible after each of 40 disable cycles. Garbage collection runs only in this test profile.

The `--icons` test compares the pixels of the Settings icon against a native `St.Icon` at rest, on hover and while pressed. It checks the three dock edges at 100%, 125%, 150% and 200% display scaling. Screenshots stay in memory inside the virtual session.

Measuring displayed frames or input latency requires a real display and graphics driver.
