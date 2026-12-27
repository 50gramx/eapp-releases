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
shot() { xcrun simctl io "$UDID" screenshot "$OUT/$1.png" >/dev/null 2>&1; if "$OCR" "$OUT/$1.png" | grep -qi "approve request"; then echo "$1: approve page YES"; return 0; fi
  if "$OCR" "$OUT/$1.png" | grep -qiE '^open in|open in .identity'; then echo "$1: iOS asks before opening"; fi; echo "$1: approve page NO"; return 1; }
stage() { echo "--- $1"; echo "HANDOFFTRACE errors so far $(grep -cE 'Unhandled Exception|EXCEPTION CAUGHT|Null check' "$OUT/trace.log")"; grep -oE 'HANDOFFTRACE [A-Za-z0-9=. -]+' "$OUT/trace.log" | tail -n +$((SEEN + 1)); SEEN=$(grep -c HANDOFFTRACE "$OUT/trace.log"); }
SEEN=0; rc=0
# A simulator stops a link from outside at "Open in ...?", so the app hands it to its own entry
# point (HANDOFF_URL, read only by the check branch): 45 s after launch, and during launch.
ask() { # $1 = seconds after launch, $2 = seconds to wait, $3 = name
  xcrun simctl terminate "$UDID" "$BID" >/dev/null 2>&1; sleep 3
  SIMCTL_CHILD_HANDOFF_URL="$(link)" SIMCTL_CHILD_HANDOFF_AFTER="$1" xcrun simctl launch "$UDID" "$BID" >/dev/null
  if [ "$1" != 0 ]; then sleep "$(($1 - 5))"; xcrun simctl io "$UDID" screenshot "$OUT/$3-before.png" >/dev/null 2>&1; fi
  sleep "$2"; stage "$3"; shot "$3" || rc=1
}
ask 45 25 1-open
ask 0 60 2-closed
kill $LOGPID 2>/dev/null
[ $rc = 0 ] && echo "handoff: PASS" || echo "handoff: FAIL"
exit $rc
