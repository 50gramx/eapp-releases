#!/usr/bin/env bash
# Installs a simulator build of one app on an iPhone and an iPad simulator, launches
# it, samples the screen, and gives a verdict per device. This repo is public, so
# the log carries VERDICTS ONLY: no app text, no OCR output, no log lines from the app.
# Screenshots are kept in <out-dir> for upload as a workflow artifact.
#
# Fails when: the process is not alive at every sample, a crash report for the app
# appears, the last screen is blank or flat (the splash never left), or the screen
# shows an error. The in-app gram is device-only (a simulator build links no
# libepnd.a), so a gram-not-running state is NOT a failure here.
#
# Usage: sim-validate.sh <Runner.app> <bundle-id> <out-dir>
set -uo pipefail
APP=$1; BID=$2; OUT=$3
mkdir -p "$OUT"
HERE=$(cd "$(dirname "$0")" && pwd)
OCR="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ocr-screen-tool"
LATEST=240
SAMPLES=(8 20 40)   # seconds after launch at which the screen is sampled

pick() { # $1 = iPhone | iPad -> UDID of the newest available simulator of that family
  xcrun simctl list devices available -j | python3 -c '
import json, re, sys
fam = sys.argv[1]
best = None
for rt, devs in json.load(sys.stdin)["devices"].items():
    if "iOS" not in rt:
        continue
    ver = tuple(int(x) for x in re.findall(r"\d+", rt.split("iOS-")[-1]))
    for d in devs:
        if d.get("isAvailable") and d["name"].startswith(fam):
            if best is None or ver > best[0]:
                best = (ver, d["udid"])
print(best[1] if best else "")' "$1"
}

# OCR helper, compiled once from its own file (not printed).
if [ ! -x "$OCR" ]; then
  swiftc -O "$HERE/ocr-screen.swift" -o "$OCR" >/dev/null 2>&1 || { echo "sim: OCR helper did not compile"; exit 1; }
fi

# Blank or flat screen: the standard deviation of luminance under 1 means nothing drawn. The
# status bar and the home bar are cut off first: on 28 Dec 2026 a white Identity screen passed,
# because the clock and the battery alone put the whole picture above the limit.
stddev() {
  python3 -c '
import sys
from PIL import Image, ImageStat
im = Image.open(sys.argv[1]).convert("L")
w, h = im.size
print(round(ImageStat.Stat(im.crop((0, int(h * 0.08), w, int(h * 0.95)))).stddev[0], 1))' "$1" 2>/dev/null || echo 0
}

verdict_device() { # $1 = iPhone | iPad
  local fam=$1 udid pid i shot sd last="" rc=0 stamp reports
  udid=$(pick "$fam")
  if [ -z "$udid" ]; then echo "$fam: no $fam simulator on this runner"; return 1; fi
  xcrun simctl boot "$udid" >/dev/null 2>&1 || true
  xcrun simctl bootstatus "$udid" -b >/dev/null 2>&1 || true
  xcrun simctl uninstall "$udid" "$BID" >/dev/null 2>&1 || true
  if ! xcrun simctl install "$udid" "$APP" >/dev/null 2>&1; then
    echo "$fam: install failed"; return 1
  fi
  stamp="$OUT/.$fam.stamp"; touch "$stamp"
  pid=$(xcrun simctl launch "$udid" "$BID" 2>/dev/null | awk -F': ' '{print $2}')
  if [ -z "$pid" ]; then echo "$fam: launch failed"; return 1; fi
  local t=0
  for s in "${SAMPLES[@]}"; do
    sleep $((s - t)); t=$s
    shot="$OUT/$fam-${s}s.png"
    xcrun simctl io "$udid" screenshot "$shot" >/dev/null 2>&1
    if ! kill -0 "$pid" 2>/dev/null; then echo "$fam: the app is not running at ${s}s (crashed or exited)"; rc=1; break; fi
    last=$shot
  done
  # A slow Mac (the Intel runners) can need minutes for a debug build's first frame: a screen still
  # blank is looked at again until LATEST seconds, and only then called blank.
  while [ "$rc" = 0 ] && [ "$t" -lt "$LATEST" ] && awk "BEGIN{exit !($(stddev "$last") < 1)}"; do
    sleep 20; t=$((t + 20)); shot="$OUT/$fam-${t}s.png"
    xcrun simctl io "$udid" screenshot "$shot" >/dev/null 2>&1
    if ! kill -0 "$pid" 2>/dev/null; then echo "$fam: the app is not running at ${t}s (crashed or exited)"; rc=1; break; fi
    last=$shot
  done
  echo "$fam: judged at ${t}s after launch"
  reports=$(find "$HOME/Library/Logs/DiagnosticReports" -newer "$stamp" -iname "*Runner*" 2>/dev/null | wc -l | tr -d ' ')
  if [ "${reports:-0}" != "0" ]; then echo "$fam: a crash report was written for the app"; rc=1; fi
  if [ -n "$last" ] && [ -s "$last" ]; then
    sd=$(stddev "$last")
    if awk "BEGIN{exit !($sd < 1)}"; then echo "$fam: the last screen is blank or flat (stddev $sd): it never left the splash"; rc=1; fi
    if "$OCR" "$last" | grep -qiE "something went wrong|unexpected error|error occurred|failed to load"; then echo "$fam: the last screen shows an error"; rc=1; fi
  else
    echo "$fam: no screenshot was taken"; rc=1
  fi
  xcrun simctl terminate "$udid" "$BID" >/dev/null 2>&1 || true
  # One simulator at a time: the iPad ran out of time on both Intel builds of 28 Dec 2026 while the
  # iPhone was still up.
  xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true
  if [ "$rc" = 0 ]; then echo "$fam: PASS (alive, drew a screen, no crash, no error screen)"; fi
  return $rc
}

overall=0
for fam in iPhone iPad; do
  verdict_device "$fam" || overall=1
done
rm -f "$OUT"/.*.stamp
if [ "$overall" = 0 ]; then echo "sim validation: PASS"; else echo "sim validation: FAIL"; fi
exit "$overall"
