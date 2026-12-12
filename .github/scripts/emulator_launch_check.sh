#!/usr/bin/env bash
# Launch check for the Android determinism job. Runs inside the emulator
# (reactivecircus/android-emulator-runner). For each brand's APK, built with NO
# brand --dart-define, it checks:
#   - the package id and launcher label are the brand's (aapt), so the native
#     identity is the brand's;
#   - the app adopted the brand from its native id at run time (the startup log
#     line "Brand: adopted <brand> from the snapshot");
#   - the process is still running after the first frame, with no fatal error;
#   - a screenshot (uploaded as a 1-day artifact) for a visual check.
# Expects: APK_A APK_B APPID_A APPID_B NAME_A NAME_B BRAND_A BRAND_B in the env.
set -uo pipefail
ADB="$ANDROID_HOME/platform-tools/adb"
AAPT=$(ls "$ANDROID_HOME"/build-tools/*/aapt 2>/dev/null | sort -V | tail -1)
OUT="${RUNNER_TEMP:-/tmp}/emulator-check"
mkdir -p "$OUT"
fail=0

ok()  { echo "[$1] $2: OK"; }
bad() { echo "[$1] $2"; fail=1; }

check_brand() { # TAG APK APPID LABEL BRAND
  local tag=$1 apk=$2 appid=$3 label=$4 brand=$5
  local badging pkg lbl pid log
  badging=$("$AAPT" dump badging "$apk")
  pkg=$(printf '%s\n' "$badging" | sed -n "s/^package: name='\([^']*\)'.*/\1/p" | head -1)
  lbl=$(printf '%s\n' "$badging" | sed -n "s/^application-label:'\(.*\)'$/\1/p" | head -1)
  [ "$pkg" = "$appid" ] && ok "$tag" "package id $pkg" || bad "$tag" "package id '$pkg' is not '$appid'"
  [ "$lbl" = "$label" ] && ok "$tag" "label '$lbl'" || bad "$tag" "label '$lbl' is not '$label'"

  "$ADB" logcat -c
  "$ADB" install -r "$apk" > "$OUT/install-$tag.txt" 2>&1 || { bad "$tag" "install failed (see install-$tag.txt)"; return; }
  "$ADB" shell monkey -p "$appid" -c android.intent.category.LAUNCHER 1 > /dev/null 2>&1
  sleep 60   # first frame
  pid=$("$ADB" shell pidof "$appid" 2>/dev/null | tr -d '\r')
  [ -n "$pid" ] && ok "$tag" "process running (pid $pid)" || bad "$tag" "process is not running after launch"

  log="$OUT/logcat-$tag.txt"
  "$ADB" logcat -d > "$log" 2>&1
  if grep -q "Brand: adopted $brand from the snapshot" "$log"; then
    ok "$tag" "runtime adopted brand $brand from its native id"
  else
    bad "$tag" "no 'adopted $brand' line in the startup log"
  fi
  if grep -qE "FATAL EXCEPTION|Dart Error|Unhandled Exception" "$log"; then
    bad "$tag" "fatal error in the log"
  else
    ok "$tag" "no fatal error in the log"
  fi

  "$ADB" exec-out screencap -p > "$OUT/screen-$tag.png" 2>/dev/null || bad "$tag" "screenshot failed"
  "$ADB" shell uiautomator dump /sdcard/ui.xml > /dev/null 2>&1
  "$ADB" shell cat /sdcard/ui.xml > "$OUT/ui-$tag.xml" 2>/dev/null
  if grep -q "$label" "$OUT/ui-$tag.xml" 2>/dev/null; then
    ok "$tag" "brand name '$label' is in the UI"
  else
    echo "[$tag] brand name '$label' not in the UI dump (Flutter may not expose text; check screen-$tag.png)"
  fi

  "$ADB" shell am force-stop "$appid" > /dev/null 2>&1
  "$ADB" uninstall "$appid" > /dev/null 2>&1 || true
}

check_brand A "$APK_A" "$APPID_A" "$NAME_A" "$BRAND_A"
check_brand B "$APK_B" "$APPID_B" "$NAME_B" "$BRAND_B"

echo "launch check verdict: $([ $fail = 0 ] && echo PASS || echo FAIL)"
exit $fail
