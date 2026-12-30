#!/usr/bin/env bash
set -euo pipefail

project_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
schema_dir=$(mktemp -d)
trap 'rm -rf "$schema_dir"' EXIT

cd "$project_root"
if [[ $# -gt 1 || ($# == 1 && $1 != --shexli) ]]; then
    echo "Usage: $0 [--shexli]" >&2
    exit 2
fi

echo "[1/4] Strict GSettings schema compilation..."
glib-compile-schemas --strict --targetdir="$schema_dir" schemas

echo "[2/4] Local packaging & GNOME 50/51 static audit..."
python3 scripts/ego-audit.py

echo "[3/4] GJS ES-module syntax check..."
mapfile -t js_files < <(find . -type f -name '*.js' -not -path './.git/*' | sort)
gjs -c '
    const GLib = imports.gi.GLib;
    for (const file of ARGV) {
        const [, bytes] = GLib.file_get_contents(file);
        Reflect.parse(new TextDecoder().decode(bytes), { source: file, target: "module" });
    }
' "${js_files[@]}"

echo "[4/4] Running GJS unit & integration test suite..."
gi_paths=()
for path in /usr/lib64/gnome-shell /usr/lib64/mutter-* /usr/lib/gnome-shell /usr/lib/mutter-*; do
    [[ -d "$path" ]] && gi_paths+=("$path")
done
if ((${#gi_paths[@]})); then
    joined=$(IFS=:; printf '%s' "${gi_paths[*]}")
    export GI_TYPELIB_PATH="${joined}${GI_TYPELIB_PATH:+:$GI_TYPELIB_PATH}"
    export LD_LIBRARY_PATH="${joined}${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi

export AQUA_SCHEMA_DIR="$schema_dir"
export GSETTINGS_BACKEND=memory

for test_file in tests/*.test.js; do
    echo "  -> $test_file"
    gjs -m "$test_file"
done

if [[ ${1:-} == --shexli ]]; then
    ./scripts/package.sh "$schema_dir"
    shexli "$schema_dir"/*.zip --format json > "$schema_dir/review.json"
    python3 - "$schema_dir/review.json" <<'PYTHON'
import json, sys

with open(sys.argv[1]) as report:
    findings = json.load(report)["findings"]
for item in findings:
    print(item["severity"], item["rule_id"], item["message"])
    for source in item.get("evidence", []):
        print(f"  {source.get('path')}:{source.get('line')}")
if any(item["severity"] != "manual_review" for item in findings):
    sys.exit("Shexli flagged issues in the package.")
print(f"Shexli found no errors or warnings. {len(findings)} item(s) require manual review.")
PYTHON
fi

echo "AquaDockPro local checks passed."
