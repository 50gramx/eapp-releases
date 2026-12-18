#!/usr/bin/env bash
# Attach a build's screenshots to its release, so the catalog (tools/generate-
# catalog.mjs) shows them on that app's page for that platform.
# Usage: publish-screens.sh <release-tag> <platform> <dir>   (env: GH_TOKEN)
# <dir> holds <device>-<seconds>s.png (what sim-validate.sh writes) or
# <device>.png. The latest sample per device is uploaded as
# screen-<platform>-<device>.png (replacing the previous one). Never fails the
# build: screens are a courtesy, not a gate.
TAG=$1; PLATFORM=$2; DIR=$3
[ -n "$TAG" ] && [ -n "$PLATFORM" ] && [ -d "$DIR" ] || { echo "screens: nothing to publish"; exit 0; }
stage=$(mktemp -d)
for f in $(ls "$DIR"/*.png 2>/dev/null | sort -V); do
  base=$(basename "$f" .png)
  device=$(echo "${base%%-[0-9]*s}" | tr 'A-Z' 'a-z' | tr -cd 'a-z0-9')
  [ -n "$device" ] && cp "$f" "$stage/screen-$PLATFORM-$device.png"   # sorted: later sample wins
done
set -- "$stage"/screen-*.png
[ -e "$1" ] || { echo "screens: none found in $DIR"; exit 0; }
gh release upload "$TAG" "$@" --clobber >/dev/null 2>&1 \
  && echo "screens: published $# to $TAG" || echo "screens: upload to $TAG did not go through (not a failure)"
exit 0
