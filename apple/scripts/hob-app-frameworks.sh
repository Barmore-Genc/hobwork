#!/usr/bin/env bash
# Fails when a hob app (or its notification extension) links Health or Apple Home. Those stay in
# the Hobwork app; code for them in a hob app makes App Store Connect reject the build for
# missing purpose strings. `just hob-upload` runs it on the archive before uploading.
#
#   scripts/hob-app-frameworks.sh <path to HobApp.app>
set -euo pipefail
app="${1:?usage: hob-app-frameworks.sh <HobApp.app>}"
found=0
while IFS= read -r binary; do
    if linked="$(otool -L "$binary" | grep -E '/(HealthKit|HomeKit)\.framework/')"; then
        echo "${binary#"$app"/} links:" >&2
        echo "$linked" >&2
        found=1
    fi
done < <(find "$app" -type f -perm -u+x ! -name '*.dylib' -print)
if [ "$found" -ne 0 ]; then
    echo "Leave Health and Home code out of the hob apps (project.yml, HobApp excludes, HOB_APP)." >&2
    exit 1
fi
echo "No Health or Home frameworks in $(basename "$app")."
