"""Which brands build-eapp-ios.yml builds this run, and which of them upload.

Every brand whose contract has an ios: block (its team-id at least) is an
iOS app. Its bundle id is the contract's ios.bundle-id when it names one, else
the brand's store identity by the usual nomenclature
(resolve_contract_delivery.mjs: its Android applicationId).
One is rebuilt when what it is made from differs from its last build's
marker, or on demand. "What it is made from" is build-plan.mjs's fingerprint:
eapp-live minus docs, tests and other platforms' folders, the brand's
resolved contract, the workflow, the iOS gram.

THE UPLOAD BUDGET (20 Dec 2026). Apple refused TestFlight uploads for the whole
account at 17:37 IST on 20 Dec ("Upload limit reached ... wait 1 day"), after
more than 150 uploads that day. Every upload now goes through
.github/apple_budget.py, which learns the limit from Apple's refusals (see that
file for the HOLD, CAPACITY, RESERVE and NIGHTLY numbers and where each comes
from). This script applies them to one run:

  1. HOLD. While Apple's stated wait since the last refusal has not passed, a
     scheduled run builds nothing and uploads nothing. A forced run for one brand
     fails with the time the hold ends (it would only restart Apple's clock).
  2. ORDER. Brands in .github/ios_priority.json first (their order), then brands
     whose OWN contract or recipe changed, then brands whose change is shared code
     only (eapp-live or the in-app gram). Within a group: higher usage first.
     USAGE = GitHub release download counts of each brand's iOS release, from
     data/catalog.json (the catalog generator's own counts; no other source is
     read). Ties: alphabetical.
  3. SHARED-ONLY. A brand whose only change is shared code uploads at most once
     per 24 h (its last accepted upload is in the ledger). Its build waits.
  4. BUDGET. Nightly uploads stop when the learned nightly allowance for the day
     is used. Weekly and stable (every non-nightly channel) reserve their part of
     the day's limit, so nightly never takes it.
  Brands that do not fit are deferred (not built); their marker stays old, so the
  next scheduled run considers them again.

Forced runs (one brand, from a person or the cascade) skip the allowance but
not the hold.

Writes `brands` (JSON list), `uploads` (JSON map brand -> upload to TestFlight?),
`any`, `fingerprints` and `summary` to GITHUB_OUTPUT, and the decisions with
their sources to GITHUB_STEP_SUMMARY.
"""
import glob
import json
import os
import subprocess
import sys

import yaml

import apple_budget

PLATFORM = "ios"


def ios_brands():
    out = set()
    for f in glob.glob("contracts/**/ethosapps.yaml", recursive=True):
        for e in yaml.safe_load(open(f, encoding="utf-8")) or []:
            b = e.get("brand") if isinstance(e, dict) else None
            ios = (b or {}).get("ios") if isinstance(b, dict) else None
            if isinstance(ios, dict) and (ios.get("bundle-id") or ios.get("team-id")):
                out.add(b["id"])
    return sorted(out)


PRIORITY_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ios_priority.json")


def priority_list():
    with open(PRIORITY_FILE, encoding="utf-8") as f:
        return list(json.load(f).get("priority", []))


def last_built(brand):
    """The brand's iOS marker on the checked-out eapp-releases, or {}."""
    path = os.path.join("data", "last-built", "%s-ios.json" % brand)
    if not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8") as f:
        return json.load(f)


CATALOG = os.path.join("data", "catalog.json")


def catalog_usage():
    """(downloads per brand for its iOS release, brands shipping a non-nightly iOS channel).

    Both come from data/catalog.json, written by generate_catalog.yml from the
    GitHub release asset counts. Empty when the catalog is missing (ranking then
    falls back to the priority list and the alphabet)."""
    if not os.path.exists(CATALOG):
        return {}, set()
    with open(CATALOG, encoding="utf-8") as f:
        catalog = json.load(f)
    downloads, wk = {}, set()
    for p in catalog.get("products", []):
        b = p.get("brandId")
        for r in p.get("releases", []):
            if r.get("platform") != PLATFORM:
                continue
            downloads[b] = downloads.get(b, 0) + (r.get("downloads") or 0)
            if r.get("channel") not in (None, "nightly"):
                wk.add(b)
    return downloads, wk


def change_kind(brand, parts):
    """'shared' when only eapp-live or the in-app gram changed since the last build;
    'own' when the brand's contract or recipe changed, or there is no comparable marker."""
    old = last_built(brand).get("parts") or {}
    if not old or not parts:
        return "own"
    if all(old.get(k) == parts.get(k) for k in ("contracts", "recipe")):
        return "shared"
    return "own"


def plan(brand, now):
    """build-plan.mjs's verdict for one brand: (rebuild?, fingerprint, parts)."""
    out = os.path.join(os.environ.get("RUNNER_TEMP", "/tmp"), "plan-%s.out" % brand)
    open(out, "w").close()
    subprocess.run(["node", ".github/scripts/build-plan.mjs", "--brand", brand, "--platform", "ios",
                    "--channel", "ios", "--marker-name", "%s-ios" % brand, "--promotable", "false",
                    "--eapp", ".plan-eapp", "--contracts", "contracts",
                    "--workflow", ".github/workflows/build-eapp-ios.yml",
                    "--epnd-state", os.environ.get("EPND_STATE", ""), "--legacy", now],
                   check=True, env=dict(os.environ, GITHUB_OUTPUT=out))
    vals = dict(line.split("=", 1) for line in open(out).read().splitlines() if "=" in line)
    return vals.get("action") == "build", vals.get("fingerprint", ""), json.loads(vals.get("parts") or "{}")


def summary(lines):
    text = "\n".join(lines) + "\n"
    print(text)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as f:
            f.write(text)


def main():
    only = os.environ.get("ONLY", "").strip()
    forced = os.environ.get("FORCED") == "true"
    now_text = " ".join(os.environ["NOW"].split())
    brands = ios_brands()
    print("brands declaring iOS:", " ".join(brands) or "(none)")
    if only and only not in brands:
        sys.exit(f"brand {only} declares no ios block in its contract")

    now = apple_budget.utcnow()
    evs = apple_budget.events(PLATFORM)
    until = apple_budget.hold_until(evs)
    held = until is not None and now < until
    if forced and held:
        sys.exit(f"Apple refused iOS uploads; a stated wait holds uploads until {until.isoformat()}. "
                 "Not building: a build now would be refused and restart Apple's clock.")

    priority = priority_list()
    downloads, weekly_stable = catalog_usage()

    prints, plans = {}, {}
    for b in brands:
        if only and b != only:
            continue
        try:
            rebuild, fingerprint, parts = plan(b, now_text)
        except subprocess.CalledProcessError:
            # One brand whose contract is broken (elastic: its app-icon file is
            # missing) must not stop every other iOS brand from building. A run
            # asked for that brand alone still fails.
            if only:
                raise
            print(f"::error::{b}: build plan failed (contract problem); skipped this run")
            continue
        prints[b] = {"fingerprint": fingerprint, "parts": parts}
        plans[b] = (rebuild, parts)

    def rank(b):
        pri = priority.index(b) if b in priority else len(priority)
        kind = 0 if change_kind(b, plans[b][1]) == "own" else 1
        return (pri, kind, -downloads.get(b, 0), b)

    candidates = [b for b in plans if forced or plans[b][0]]
    candidates.sort(key=rank)

    remaining, budget_text = apple_budget.nightly_remaining(
        evs, now, bootstrap=len(brands), weekly_stable_brands=len(weekly_stable))

    lines = ["### iOS build plan (%s)" % now.strftime("%Y-%m-%d %H:%M UTC"),
             "- ranking: .github/ios_priority.json, then own contract/recipe changes, then "
             "iOS release download counts (data/catalog.json; %d brands with nonzero counts), then alphabetical"
             % sum(1 for b in downloads if downloads[b]),
             "- budget: " + budget_text,
             "- hold: " + ("until %s" % until.isoformat() if held else "none")]

    todo, uploads, deferred = [], {}, []
    for b in candidates:
        if forced:
            todo.append(b)
            uploads[b] = True
            continue
        kind = change_kind(b, plans[b][1])
        if held:
            deferred.append((b, "Apple hold until %s" % until.isoformat()))
        elif kind == "shared" and apple_budget.brand_uploaded_within_day(evs, b, now):
            deferred.append((b, "shared change only, already uploaded in the last 24 h"))
        elif len(todo) >= remaining:
            deferred.append((b, "nightly allowance used for today"))
        else:
            todo.append(b)
            uploads[b] = True

    # Brands the plan says need no build are not listed (unchanged).
    for b in todo:
        print(b, "-> build and upload (%s, %d downloads)" % (
            "priority" if b in priority else change_kind(b, plans[b][1]), downloads.get(b, 0)))
    for b, why in deferred:
        print(b, "deferred:", why)
    lines.append("- building and uploading (%d): %s" % (len(todo), " ".join(todo) or "(none)"))
    if deferred:
        lines.append("- deferred (%d): %s" % (len(deferred),
                                               "; ".join("%s: %s" % d for d in deferred)))
    summary(lines)

    # Priority brands first (in the file's order), then the rest by the ranking above.
    todo.sort(key=rank)
    print("building:", todo)
    with open(os.environ["GITHUB_OUTPUT"], "a") as o:
        o.write("brands=%s\n" % json.dumps(todo))
        o.write("uploads=%s\n" % json.dumps({b: uploads[b] for b in todo}, separators=(",", ":")))
        o.write("any=%s\n" % ("true" if todo else "false"))
        o.write("fingerprints=%s\n" % json.dumps(prints, separators=(",", ":")))


if __name__ == "__main__":
    main()
