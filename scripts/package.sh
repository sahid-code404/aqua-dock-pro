#!/usr/bin/env bash
set -euo pipefail

project_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
out_dir="${1:-$project_root/dist}"
mkdir -p "$out_dir"

cd "$project_root"
zip_path="$out_dir/aqua-dock-pro@shaque.shell-extension.zip"
rm -f "$zip_path"

gnome-extensions pack --force \
    --extra-source=LICENSE \
    --extra-source=compat \
    --extra-source=core \
    --extra-source=dock \
    --extra-source=downloads \
    --extra-source=math \
    --extra-source=prefs \
    --extra-source=services \
    --extra-source=ui \
    --out-dir="$out_dir" \
    .

python3 - "$zip_path" << 'PY'
import json, sys, zipfile
zip_path = sys.argv[1]
disallowed = ("tests/", "scripts/", ".github/", ".git/", "README.md", "CHANGELOG.md", "gschemas.compiled")
with zipfile.ZipFile(zip_path) as zf:
    names = zf.namelist()
    for req in ("metadata.json", "extension.js", "prefs.js", "stylesheet.css",
                "schemas/org.gnome.shell.extensions.aqua-dock-pro.gschema.xml"):
        assert req in names, f"Missing required file in bundle: {req}"
    for name in names:
        for bad in disallowed:
            assert not name.startswith(bad) and not name.endswith(bad), f"Disallowed file in bundle: {name}"
    meta = json.loads(zf.read("metadata.json").decode("utf-8"))
    assert meta["uuid"] == "aqua-dock-pro@shaque"
    assert meta["shell-version"] == ["50", "51"]
    assert "session-modes" not in meta
    print(f"Bundle audited OK: {zip_path} ({len(names)} files)")
PY
