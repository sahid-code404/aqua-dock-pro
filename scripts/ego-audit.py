#!/usr/bin/env python3
"""Local checks for packaging, lifecycle and GNOME Shell compatibility."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PACKAGE_DIRS = ("compat", "core", "dock", "downloads", "math", "prefs", "services", "ui")
CLIPBOARD_RUNTIME_ALLOWLIST = {Path("downloads/fileClipboard.js")}
POPUP_ANIM_ALLOWLIST = {Path("compat/shell.js")}

IMPORT_RE = re.compile(
    r"(?m)^\s*(?:import|export)\s+(?:[^'\";]+?\s+from\s+)?['\"]([^'\"]+)['\"]\s*;?"
)
CLIPBOARD_RE = re.compile(r"\bSt\.Clipboard\b|\bClipboard\.get_default\s*\(")


def shipped_js() -> set[Path]:
    files = {Path("extension.js"), Path("prefs.js")}
    for d in PACKAGE_DIRS:
        base = ROOT / d
        if base.is_dir():
            files.update(p.relative_to(ROOT) for p in base.rglob("*.js"))
    return files


def local_imports(path: Path) -> set[Path]:
    text = (ROOT / path).read_text(encoding="utf-8")
    out: set[Path] = set()
    for spec in IMPORT_RE.findall(text):
        if not spec.startswith("."):
            continue
        candidate = (path.parent / spec).resolve()
        try:
            rel = candidate.relative_to(ROOT.resolve())
        except ValueError:
            raise SystemExit(f"Local import escapes extension root: {path}: {spec}")
        if rel.suffix == "":
            rel = rel.with_suffix(".js")
        out.add(rel)
    return out


def closure(root: Path, allowed: set[Path]) -> set[Path]:
    seen: set[Path] = set()
    stack = [root]
    while stack:
        cur = stack.pop()
        if cur in seen:
            continue
        if cur not in allowed:
            raise SystemExit(f"Imported JS is not packaged: {cur}")
        seen.add(cur)
        for dep in local_imports(cur):
            if not (ROOT / dep).is_file():
                raise SystemExit(f"Missing local import: {cur} -> {dep}")
            stack.append(dep)
    return seen


def matches(path: Path, regex: re.Pattern[str]) -> list[tuple[int, str]]:
    out = []
    for lineno, line in enumerate((ROOT / path).read_text(encoding="utf-8").splitlines(), 1):
        if regex.search(line):
            out.append((lineno, line.strip()))
    return out


def check_pattern(label: str, files: set[Path], pattern: str, allow: set[Path] | None = None) -> list[str]:
    rx = re.compile(pattern)
    errs: list[str] = []
    for path in sorted(files):
        if allow and path in allow:
            continue
        for lineno, line in matches(path, rx):
            errs.append(f"{label}: {path}:{lineno}: {line}")
    return errs


def main() -> int:
    packaged = shipped_js()
    runtime = closure(Path("extension.js"), packaged)
    prefs = closure(Path("prefs.js"), packaged)
    reachable = runtime | prefs

    errors: list[str] = []

    unreachable = sorted(packaged - reachable)
    for p in unreachable:
        errors.append(f"EGO-P-007 unreachable packaged JS: {p}")

    # Process boundary isolation
    errors += check_pattern("legacy imports.* API", reachable, r"\bimports\.")
    errors += check_pattern("EGO-I-002 GTK/GDK/Adw in Shell runtime", runtime, r"from\s+['\"]gi://(?:Gtk|Gdk|Adw)(?:\?|['\"])")
    errors += check_pattern("EGO-I-003 Shell/Clutter/St/Meta in prefs", prefs, r"from\s+['\"]gi://(?:Clutter|Meta|St|Shell)(?:\?|['\"])")

    # Clipboard confinement
    for path in sorted(runtime):
        for lineno, line in matches(path, CLIPBOARD_RE):
            if path not in CLIPBOARD_RUNTIME_ALLOWLIST:
                errors.append(f"EGO-A-005 undeclared Shell clipboard access: {path}:{lineno}: {line}")
    clip_file = ROOT / "downloads/fileClipboard.js"
    if clip_file.is_file() and "St.Clipboard.get_default().set_content(" not in clip_file.read_text(encoding="utf-8"):
        errors.append("fileClipboard.js must use St.Clipboard.get_default().set_content(")

    # Reviewer-hostile / synchronous / dynamic APIs (across BOTH runtime and prefs)
    errors += check_pattern("EGO-X-002 synchronous subprocess", reachable, r"\bGLib\.(?:spawn_sync|spawn_command_line_sync)\s*\(|\.communicate(?:_utf8)?\s*\(")
    errors += check_pattern("EGO-X-004 synchronous file I/O", reachable, r"\bGLib\.file_(?:get|set)_contents\s*\(|\.load_contents\s*\(|\.replace_contents\s*\(")
    errors += check_pattern("forced GObject run_dispose()", reachable, r"\brun_dispose\s*\(")
    errors += check_pattern("dynamic code execution", reachable, r"\beval\s*\(|\bnew\s+Function\s*\(")
    errors += check_pattern("rogue extension Gio.Settings instantiation", reachable, r"new\s+Gio\.Settings\s*\(\s*\{\s*schema_id\s*:\s*['\"]org\.gnome\.shell\.extensions\.aqua-dock-pro['\"]")
    errors += check_pattern("private cross-extension BMS monkey-patching", reachable, r"\bglobal\.blur_my_shell\b")

    # Deprecated GTK4/Libadwaita APIs in prefs
    errors += check_pattern("deprecated Adw.MessageDialog", prefs, r"\bAdw\.MessageDialog\b")
    errors += check_pattern("deprecated Gtk.show_uri", prefs, r"\bGtk\.show_uri\b")

    # GNOME Shell 51 removals & ABI breaks
    errors += check_pattern("GNOME-51 removed Shell.GLSLEffect", runtime, r"\bShell\.GLSLEffect\b")
    errors += check_pattern("GNOME-51 removed Clutter.get_default_backend()", runtime, r"\bClutter\.get_default_backend\s*\(")
    errors += check_pattern("GNOME-51 removed pointerWatcher", runtime, r"resource:///org/gnome/shell/ui/pointerWatcher\.js")
    errors += check_pattern("GNOME-51 async disable()", {Path("extension.js")}, r"\basync\s+disable\s*\(")
    errors += check_pattern("GNOME-51 legacy PopupAnimation outside compat", runtime, r"BoxPointer\.PopupAnimation", allow=POPUP_ANIM_ALLOWLIST)
    errors += check_pattern("GNOME-51 direct addChrome() outside compat/shell.js (use addChromeSafe)", runtime, r"\baddChrome\s*\(", allow=POPUP_ANIM_ALLOWLIST)
    errors += check_pattern("deprecated St.BoxLayout vertical property", runtime, r"\bvertical\s*:\s*(?:true|false)\b")

    # Stylesheet validity: St CSS does not support !important
    css_path = ROOT / "stylesheet.css"
    if css_path.is_file():
        for lineno, line in matches(Path("stylesheet.css"), re.compile(r"!important")):
            errors.append(f"invalid St CSS !important: stylesheet.css:{lineno}: {line}")

    # Metadata & changelog checks
    meta = json.loads((ROOT / "metadata.json").read_text(encoding="utf-8"))
    if meta.get("uuid") != "aqua-dock-pro@shaque":
        errors.append("metadata uuid must be aqua-dock-pro@shaque")
    if meta.get("shell-version") != ["50", "51"]:
        errors.append("metadata shell-version must be ['50', '51']")
    if meta.get("session-modes") == ["user"]:
        errors.append("EGO-M-005 omit session-modes when it only contains user")
    desc = str(meta.get("description", "")).lower()
    if "clipboard" not in desc or "folder-stack" not in desc:
        errors.append("metadata description must disclose clipboard and folder-stack clipboard access")

    changelog = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
    m = re.search(r"(?m)^## (\d+)$", changelog)
    if not m or int(m.group(1)) != meta.get("version"):
        errors.append("metadata.json version must match top CHANGELOG.md heading")

    if errors:
        print("Local audit FAILED:", file=sys.stderr)
        for e in errors:
            print(f"  - {e}", file=sys.stderr)
        return 1

    print(
        f"Local audit PASSED ({len(runtime)} runtime JS, {len(prefs)} prefs JS, "
        f"{len(reachable)} total reachable packaged JS)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
