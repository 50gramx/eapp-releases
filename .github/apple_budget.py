"""Apple TestFlight upload budget: learned from Apple's own refusals.

Apple limits uploads per ACCOUNT per day ("Upload limit reached ... Please wait
1 day and try again"). The limit is not published and not constant, so nothing
here hard-codes it. Every upload this CI makes is written to a ledger, one file
per event, under data/upload-ledger/<platform>/ in this repo:

  {"event": "accepted" | "refused" | "failed", "at": "<UTC ISO time>",
   "platform": "ios", "brand": "...", "channel": "nightly",
   "run_id": "...", "wait_seconds": <int or null>, "message": "<Apple's words>"}

One file per event means parallel builds never edit the same file, so they never
conflict on push. Everything the scheduler decides is derived from these files:

  HOLD        Apple refused an upload at time R and said to wait W. No upload is
              attempted on that platform before R + W (wait_seconds parsed from
              Apple's message; if the message names no wait, the next UTC midnight
              after R, the limit's own day boundary). A refused attempt during a
              hold would restart the clock, so none is made.
  CAPACITY    The learned daily limit: uploads Apple ACCEPTED in the 24 h before
              the last refusal. Until a refusal has been seen, the bootstrap is the
              number of brands on the platform (each brand once a day), so the
              first day cannot exceed one upload per brand.
  RESERVE     What weekly and stable (every non-nightly channel) need on this
              platform: the busiest measured day of their accepted uploads. Until
              one has been measured, the number of brands whose catalog says they
              ship on such a channel. Nightly never takes this part of CAPACITY.
  NIGHTLY     CAPACITY - RESERVE, less every upload accepted in the last 24 h (any
              channel). Nightly uploads stop when this runs out.

Usage (the build workflow records outcomes):
  python3 .github/apple_budget.py record --platform ios --brand evo --channel nightly \
      --outcome refused --run-id 123 --message-file "$RUNNER_TEMP/upload.log"
"""
import argparse
import datetime as dt
import glob
import json
import os
import re
from collections import Counter

LEDGER = os.path.join("data", "upload-ledger")
DAY = dt.timedelta(days=1)
WAIT_UNITS = {"second": 1, "minute": 60, "hour": 3600, "day": 86400, "week": 604800}


def utcnow():
    return dt.datetime.now(dt.timezone.utc)


def parse_ts(text):
    return dt.datetime.fromisoformat(text.replace("Z", "+00:00"))


def parse_wait_seconds(message):
    """Apple's stated wait, in seconds, from its message; None when it states none."""
    m = re.search(r"wait\s+(\d+)\s*(second|minute|hour|day|week)s?", message or "", re.I)
    if not m:
        m = re.search(r"\b(a|an|one)\s+(day|hour|week)\b", message or "", re.I)
        if not m:
            return None
        return WAIT_UNITS[m.group(2).lower()]
    return int(m.group(1)) * WAIT_UNITS[m.group(2).lower()]


def events(platform, root=LEDGER):
    """Every recorded upload event for a platform, oldest first."""
    out = []
    for path in glob.glob(os.path.join(root, platform, "*.json")):
        with open(path, encoding="utf-8") as f:
            e = json.load(f)
        e["at"] = parse_ts(e["at"])
        out.append(e)
    return sorted(out, key=lambda e: e["at"])


def last_refusal(evs):
    refusals = [e for e in evs if e.get("event") == "refused"]
    return refusals[-1] if refusals else None


def hold_until(evs):
    """When uploads may be tried again after the last refusal; None when none refused."""
    last = last_refusal(evs)
    if last is None:
        return None
    if last.get("wait_seconds") is not None:
        return last["at"] + dt.timedelta(seconds=last["wait_seconds"])
    # No stated wait: the limit is daily, so the next UTC midnight after the refusal.
    midnight = last["at"].replace(hour=0, minute=0, second=0, microsecond=0)
    return midnight + DAY


def accepted_between(evs, start, end, channel=None):
    return sum(1 for e in evs if e.get("event") == "accepted"
               and start <= e["at"] < end and (channel is None or e.get("channel") == channel))


def capacity(evs, bootstrap):
    """Learned uploads per day. Accepted in the 24 h before the last refusal; the
    bootstrap (brands on the platform, one each a day) until a refusal teaches it.
    A refusal with no accepted uploads before it in the ledger teaches nothing."""
    last = last_refusal(evs)
    if last is None:
        return bootstrap, "bootstrap: one upload per brand a day (no refusal recorded yet)"
    learned = accepted_between(evs, last["at"] - DAY, last["at"])
    if learned == 0:
        return bootstrap, "bootstrap: the last refusal had no accepted uploads before it in the ledger"
    return learned, "learned: accepted in the 24 h before the refusal of %s" % last["at"].isoformat()


def reserve(evs, weekly_stable_brands):
    """Weekly and stable need per day: the busiest measured day, else the catalog's count."""
    per_day = Counter(e["at"].date() for e in evs
                      if e.get("event") == "accepted" and e.get("channel") not in (None, "nightly"))
    if per_day:
        return max(per_day.values()), "measured: busiest day of weekly/stable accepted uploads"
    return weekly_stable_brands, "catalog: brands shipping a weekly/stable channel on this platform"


def nightly_remaining(evs, now, bootstrap, weekly_stable_brands):
    """(uploads nightly may still take now, text describing the numbers)."""
    cap, cap_src = capacity(evs, bootstrap)
    res, res_src = reserve(evs, weekly_stable_brands)
    used = accepted_between(evs, now - DAY, now + DAY)
    remaining = max(0, cap - res - used)
    text = "capacity %d (%s); reserve %d (%s); accepted in last 24 h %d; nightly may take %d" % (
        cap, cap_src, res, res_src, used, remaining)
    return remaining, text


def brand_uploaded_within_day(evs, brand, now, channel="nightly"):
    """True when Apple accepted this brand's upload on this channel in the last 24 h."""
    return any(e.get("event") == "accepted" and e.get("brand") == brand
               and e.get("channel") == channel and now - DAY <= e["at"] for e in evs)


def record(args):
    now = utcnow()
    message = ""
    if args.message_file and os.path.exists(args.message_file):
        with open(args.message_file, encoding="utf-8", errors="replace") as f:
            text = f.read()
        # Keep only the lines Apple wrote about the refusal, not the whole build log.
        message = " ".join(line.strip() for line in text.splitlines()
                           if re.search(r"limit|wait|error|refus|invalid", line, re.I))[:500]
    wait = parse_wait_seconds(message) if args.outcome == "refused" else None
    event = {
        "event": args.outcome,
        "at": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "platform": args.platform,
        "brand": args.brand,
        "channel": args.channel,
        "run_id": str(args.run_id),
        "wait_seconds": wait,
        "message": message if args.outcome != "accepted" else "",
    }
    folder = os.path.join(args.root, args.platform)
    os.makedirs(folder, exist_ok=True)
    name = "%s-%s-%s-%s.json" % (now.strftime("%Y%m%dT%H%M%SZ"), args.run_id, args.brand, args.outcome)
    with open(os.path.join(folder, name), "w", encoding="utf-8") as f:
        json.dump(event, f, indent=2)
        f.write("\n")
    print("ledger:", os.path.join(folder, name), event["event"], "wait_seconds=%s" % wait)


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("record")
    r.add_argument("--root", default=LEDGER)
    r.add_argument("--platform", required=True)
    r.add_argument("--brand", required=True)
    r.add_argument("--channel", required=True)
    r.add_argument("--outcome", required=True, choices=["accepted", "refused", "failed"])
    r.add_argument("--run-id", required=True)
    r.add_argument("--message-file")
    r.set_defaults(fn=record)
    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
