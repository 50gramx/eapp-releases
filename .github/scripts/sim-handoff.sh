#!/usr/bin/env bash
# Sends the Identity app a sign-in request the way Portfolio does, on an iPhone simulator, with
# Identity open and with it closed. PUBLIC LOG: prints only our own HANDOFFTRACE stage names and
# yes/no; the screens go to the artifact.
# Usage: sim-handoff.sh <Runner.app> <bundle-id> <out-dir>
set -uo pipefail
APP=$1; BID=$2; OUT=$3; mkdir -p "$OUT"
HERE=$(cd "$(dirname "$0")" && pwd)
OCR="${RUNNER_TEMP:-/tmp}/ocr-screen-tool"
[ -x "$OCR" ] || swiftc -O "$HERE/ocr-screen.swift" -o "$OCR" >/dev/null 2>&1
UDID=$(xcrun simctl list devices available -j | python3 -c '
import json,re,sys
best=None
for rt,devs in json.load(sys.stdin)["devices"].items():
    if "iOS" not in rt: continue
    v=tuple(int(x) for x in re.findall(r"\d+",rt.split("iOS-")[-1]))
    for d in devs:
        if d["name"].startswith("iPhone") and (best is None or v>best[0]): best=(v,d["udid"])
print(best[1])')
xcrun simctl boot "$UDID" >/dev/null 2>&1; xcrun simctl bootstatus "$UDID" -b >/dev/null 2>&1
xcrun simctl install "$UDID" "$APP" || { echo "install failed"; exit 1; }
xcrun simctl spawn "$UDID" log stream --level debug --style compact --predicate 'eventMessage CONTAINS "HANDOFFTRACE" OR eventMessage CONTAINS "Unhandled Exception" OR eventMessage CONTAINS "EXCEPTION CAUGHT" OR eventMessage CONTAINS "Null check operator"' > "$OUT/trace.log" 2>/dev/null &
LOGPID=$!
link() { python3 -c '
import base64,json,time,datetime
n=datetime.datetime.now(datetime.timezone.utc); f=lambda t:t.strftime("%Y-%m-%dT%H:%M:%SZ"); b=lambda x:base64.urlsafe_b64encode(x).decode().rstrip("=")
r={"v":1,"action":"sign-in","requester":{"brand_id":"portfolio","bundle_id":"com.fiftygramx.fifty.zero.portfolio","gram_did":"did:epn:check"},"subject":{"gramx":"personal"},"scope":["sign-in.basic","companies"],"nonce":"check-%d"%time.time(),"issued_at":f(n),"expires_at":f(n+datetime.timedelta(seconds=300)),"return_to":{"universal_link":"https://50gramx.com/handoff/v1/return/portfolio","app_scheme":"fiftygramx-portfolio://handoff"},"signature":b(b"0"*64),"payload_b64":b(b"{}")}
print("fiftygramxidentity://handoff/v1/sign-in?request="+b(json.dumps(r).encode()))'; }
# Opening the page is not enough: on 28 Dec 2026 it opened empty and this said PASS. Each case names
# the words that must be on screen.
shot() { # $1 = name, the rest = words that must show
  local name=$1 ok=0 text; shift
  xcrun simctl io "$UDID" screenshot "$OUT/$name.png" >/dev/null 2>&1; text=$("$OCR" "$OUT/$name.png")
  for w in "approve request" "$@"; do
    if echo "$text" | grep -qi -- "$w"; then echo "$name: '$w' YES"; else echo "$name: '$w' NO"; ok=1; fi
  done
  return $ok; }
stage() { echo "--- $1"; echo "HANDOFFTRACE errors so far $(grep -cE 'Unhandled Exception|EXCEPTION CAUGHT|Null check' "$OUT/trace.log")"; grep -oE 'HANDOFFTRACE [A-Za-z0-9=. -]+' "$OUT/trace.log" | tail -n +$((SEEN + 1)); SEEN=$(grep -c HANDOFFTRACE "$OUT/trace.log"); }
SEEN=0; rc=0
# A simulator stops a link from outside at "Open in ...?", so the app hands it to its own entry
# point (HANDOFF_URL, read only by the check branch): 45 s after launch, and during launch.
ask() { # $1 = seconds after launch, $2 = seconds to wait, $3 = signed in (1) or not (0), $4 = name, the rest = words
  local after=$1 wait=$2 person=$3 name=$4; shift 4
  xcrun simctl terminate "$UDID" "$BID" >/dev/null 2>&1; sleep 3
  # The simulator shares this Mac's files; iOS gives Dart no environment variables.
  if [ "$person" = 1 ]; then touch /tmp/handoff_signed_in; else rm -f /tmp/handoff_signed_in; fi
  SIMCTL_CHILD_HANDOFF_URL="$(link)" SIMCTL_CHILD_HANDOFF_AFTER="$after" xcrun simctl launch "$UDID" "$BID" >/dev/null
  if [ "$after" != 0 ]; then sleep "$((after - 5))"; xcrun simctl io "$UDID" screenshot "$OUT/$name-before.png" >/dev/null 2>&1; fi
  sleep "$wait"; stage "$name"; shot "$name" "$@" || rc=1
}
ask 45 25 1 1-open-signed-in "asks to know" "if you approve" "decline"
ask 0 60 1 2-closed-signed-in "asks to know" "if you approve" "decline"
ask 0 60 0 3-closed-signed-out "sign in once" "continue with google"
kill $LOGPID 2>/dev/null
[ $rc = 0 ] && echo "handoff: PASS" || echo "handoff: FAIL"
exit $rc
