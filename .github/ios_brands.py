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

THE MACS (23 Dec 2026). GitHub cancels a macOS job that no runner takes in about 15
minutes, with no steps run. So before choosing, this script reads every queued or
running job in the repo: a gram library (ios-lib) that is waiting or running means no
app is started; app builds in flight are capped at APP_SLOTS across runs, and all
macOS jobs at MAC_RUNNERS. A brand that failed FAIL_LIMIT times in a row with the same
inputs (data/ios-failures/<brand>.json) is skipped until its inputs change, and the
summary says so. A brand under the minimum gram library (ios_priority.json) is deferred.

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
import ios_names

PLATFORM = "ios"

# GitHub runs at most this many macOS jobs at once for the account (the standard
# macOS runners' concurrency limit). A macOS job that no runner takes in about
# 15 minutes is cancelled with no steps run, so every macOS job in flight, in any
# workflow, counts against it.
# Observed 23 Dec 2026 (public runs 02:40-03:25 UTC): the library waited 15 minutes
# while only one or two of our macOS jobs ran, so the Macs actually available to us
# are fewer than 5 (private repos sharing the pool cannot be seen). The limit is set
# to what was seen; raise it when a run shows more Macs running at once.
MAC_RUNNERS = 2
# iOS app builds in flight at once, across every run (a 15-minute schedule would
# otherwise stack up runs that all wait for the same Macs). The rest stay free
# for the gram library (build-epnd.yml, job ios-lib) and macOS app builds.
APP_SLOTS = 1
# A brand asked for by name may be the second build (28 Dec 2026: Identity and Portfolio ran
# side by side, runs 522 and 523). MAC_RUNNERS and the library-first rule still hold.
NAMED_SLOTS = 2
# Identical failures (same inputs) before a brand stops taking a Mac. A brand
# that fails the same way every time is skipped until its inputs change.
FAIL_LIMIT = 3
FAILURES = os.path.join("data", "ios-failures")
EPND_REPO = "50gramx/epn-daemon"


def ios_brands():
    out = set()
    for f in glob.glob("contracts/**/ethosapps.yaml", recursive=True):
        for e in yaml.safe_load(open(f, encoding="utf-8")) or []:
            b = e.get("brand") if isinstance(e, dict) else None
            ios = (b or {}).get("ios") if isinstance(b, dict) else None
            if isinstance(ios, dict) and (ios.get("bundle-id") or ios.get("team-id")):
                out.add(b["id"])
    return sorted(out)


def refused_names():
    """{brand: why} for brands whose app carries a name Apple has refused (ITMS-90129)."""
    why = {b["id"]: ios_names.refusal(*ios_names.names(b)) for b in ios_names.ios_blocks("contracts")}
    return {b: w for b, w in why.items() if w}


PRIORITY_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ios_priority.json")


def priority_config():
    with open(PRIORITY_FILE, encoding="utf-8") as f:
        return json.load(f)


def priority_list():
    return list(priority_config().get("priority", []))


def gh_json(args):
    """`gh api` output (paginated) with a jq filter, as text lines. Raises when GitHub is not asked."""
    out = subprocess.run(["gh", "api", "--paginate"] + args, check=True,
                         capture_output=True, text=True).stdout
    return [line for line in out.splitlines() if line.strip()]


# The last step of ios-lib (build-epnd.yml), which runs once the library is published and starts
# this workflow. From then on the job neither waits for a Mac nor holds one for longer than seconds.
# Counted as waiting, it made the very run it had started put every app off (25 Dec 2026, run 471:
# "gram library build waiting for a Mac: yes", with the library already published).
LIBRARY_PUBLISHED_STEP = "Let the iOS apps be considered again"


def live_jobs():
    """Jobs of this repo's queued or running workflow runs (not this run's).

    Each is a dict: path (its workflow file), name, macos (runs on a macOS runner).
    Raises when GitHub cannot be asked: a run then builds nothing rather than guess."""
    repo = os.environ["GITHUB_REPOSITORY"]
    me = os.environ.get("GITHUB_RUN_ID", "")
    jobs = []
    for status in ("queued", "in_progress"):
        runs = gh_json(["repos/%s/actions/runs?status=%s&per_page=100" % (repo, status),
                        "--jq", ".workflow_runs[] | [.id, .path] | @tsv"])
        for line in runs:
            rid, path = line.split("\t")
            if rid == me:
                continue
            for jl in gh_json(["repos/%s/actions/runs/%s/jobs?per_page=100" % (repo, rid),
                               "--jq", ".jobs[] | [.name, .status, ((.labels // []) | join(\",\")), "
                                       "([(.steps // [])[] | select(.status == \"in_progress\" or "
                                       ".status == \"completed\") | .name] | join(\"|\"))] | @tsv"]):
                name, st, labels, steps = jl.split("\t")
                if st != "completed" and not library_published(path, name, steps):
                    jobs.append({"path": path, "name": name, "macos": "macos" in labels})
    return jobs


def library_published(path, name, steps):
    """True for the library job once it has published and is only starting this workflow."""
    return (path.endswith("build-epnd.yml") and name == "ios-lib"
            and LIBRARY_PUBLISHED_STEP in steps.split("|"))


def gate(jobs):
    """(gram library waiting for a Mac, iOS brands in flight, iOS jobs in flight, macOS jobs in flight)."""
    library = any(j["name"] == "ios-lib" and j["path"].endswith("build-epnd.yml") for j in jobs)
    ios = [j for j in jobs if j["path"].endswith("build-eapp-ios.yml") and j["name"].startswith("build (")]
    inflight = {j["name"][len("build ("):-1] for j in ios}
    mac = sum(1 for j in jobs if j["macos"])
    return library, inflight, len(ios), mac


def library_at_least(lib, minimum):
    """True when the published gram library (epn-daemon commit `lib`) is `minimum` or newer.

    Any doubt answers False: the brand is then deferred, never built on a guess."""
    if not lib or not minimum:
        return False
    env = dict(os.environ, GH_TOKEN=os.environ.get("EPND_READ_TOKEN", ""))

    def resolve(sha):
        r = subprocess.run(["gh", "api", "repos/%s/commits/%s" % (EPND_REPO, sha), "--jq", ".sha"],
                           capture_output=True, text=True, env=env)
        return r.stdout.strip() if r.returncode == 0 else ""

    a, b = resolve(minimum), resolve(lib)
    if not a or not b:
        return False
    r = subprocess.run(["gh", "api", "repos/%s/compare/%s...%s" % (EPND_REPO, a, b), "--jq", ".status"],
                       capture_output=True, text=True, env=env)
    return r.returncode == 0 and r.stdout.strip() in ("ahead", "identical")


def app_slots(library_waiting, ios_running, mac_running, limit=APP_SLOTS):
    """How many app builds may start in this run: none while the gram library waits,
    else up to `limit` across runs and never past MAC_RUNNERS macOS jobs."""
    if library_waiting:
        return 0
    return max(0, min(limit - ios_running, MAC_RUNNERS - mac_running))


def failure_record(brand):
    """The brand's failed-build memory (data/ios-failures/<brand>.json), or {}."""
    path = os.path.join(FAILURES, "%s.json" % brand)
    if not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def repeatedly_failed(brand, fingerprint):
    """True when this brand failed FAIL_LIMIT times or more with exactly these inputs."""
    rec = failure_record(brand)
    return bool(fingerprint) and rec.get("fingerprint") == fingerprint and rec.get("count", 0) >= FAIL_LIMIT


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

    # A name Apple has refused is refused again: no Mac and no upload until the contract
    # changes it. A run asked for that brand alone fails and says why.
    refused = refused_names()
    if only in refused:
        sys.exit("%s: %s" % (only, refused[only]))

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

    jobs = live_jobs()
    # THE MACS. Library first: while the gram library is queued or running, no app
    # is started. Then no more app builds than APP_SLOTS across all runs, and never
    # more macOS jobs than the account runs at once (MAC_RUNNERS, counting the
    # library and the macOS workflow too). A brand already queued or running is not
    # queued again (its build would wait behind the first in the same group).
    library_waiting, inflight, ios_running, mac_running = gate(jobs)
    if forced and only:
        # Asked for by name: it packs the published library and does not wait for the next one
        # (28 Dec 2026: a sign-in fix waited behind a library it did not need, for a Mac GitHub
        # had none of). A brand under the minimum library is still deferred below.
        # Nor does that library count as a Mac in use here: it would leave one place for two brands.
        mac_running -= 1 if library_waiting else 0
        library_waiting = False
    limit = NAMED_SLOTS if forced and only else APP_SLOTS
    slots = app_slots(library_waiting, ios_running, mac_running, limit)
    lib_commit = os.environ.get("LIB_COMMIT", "")
    min_cfg = priority_config().get("min_gram_library") or {}
    min_brands, minimum = set(min_cfg.get("brands") or []), (min_cfg.get("epnd_commit") or "").strip()
    min_ok = library_at_least(lib_commit, minimum) if minimum and any(b in min_brands for b in plans) else True

    todo, uploads, deferred, skipped_failing = [], {}, [], []
    for b in candidates:
        fp = prints[b]["fingerprint"]
        if b in refused:
            deferred.append((b, refused[b]))
            continue
        if library_waiting:
            deferred.append((b, "gram library build waiting for a Mac (library goes first)"))
            continue
        if b in inflight:
            deferred.append((b, "already queued or running"))
            continue
        if not forced and repeatedly_failed(b, fp):
            rec = failure_record(b)
            skipped_failing.append((b, rec.get("count", 0), rec.get("likely") or rec.get("step") or "see the run"))
            continue
        if b in min_brands and minimum and not min_ok:
            deferred.append((b, "gram library older than the minimum %s (or unknown: %s)" % (minimum, lib_commit or "none published")))
            continue
        if len(todo) >= slots:
            if slots == 0:
                why = "no free Mac: %d app builds and %d macOS jobs running or queued (limits %d and %d)" % (
                    ios_running, mac_running, limit, MAC_RUNNERS)
            else:
                why = "waits for a later run: %d app slot(s) free now" % slots
            deferred.append((b, why))
            continue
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
    lines.append("- gram library (epnd-latest): %s; build waiting for a Mac: %s"
                 % (os.environ.get("LIB_COMMIT") or "none published", "yes" if library_waiting else "no"))
    lines.append("- macOS jobs running or queued: %d of %d; iOS app builds running: %d of %d"
                 % (mac_running, MAC_RUNNERS, ios_running, limit))
    if skipped_failing:
        lines.append("- skipped after repeated identical failures (until the inputs change): %s"
                     % "; ".join("%s (%d times: %s)" % s_ for s_ in skipped_failing))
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
