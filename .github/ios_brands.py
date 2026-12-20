"""Which brands build-eapp-ios.yml builds this run.

Every brand whose contract has an ios: block (its team-id at least) is an
iOS app. Its bundle id is the contract's ios.bundle-id when it names one, else
the brand's store identity by the usual nomenclature
(resolve_contract_delivery.mjs: its Android applicationId).
One is rebuilt when what it is made from differs from its last build's
marker, or on demand. "What it is made from" is build-plan.mjs's fingerprint:
eapp-live minus docs, tests and other platforms' folders, the brand's
resolved contract, the workflow, the iOS gram. A marker from before
fingerprints is compared on its three commits instead.
Order: the brands in .github/ios_priority.json come first, in that order (GitHub
starts matrix jobs in list order); the rest follow alphabetically.

Upload rule (TestFlight has a daily upload limit; a full rebuild of all 36 brands
used it up on 19 Dec 2026): a brand whose ONLY change since its last build is the
in-app gram (eapp, contracts and recipe parts equal, epnd part different) and that
is not in the priority list is built and published as a release .ipa but NOT
uploaded to TestFlight, on a scheduled run. Every other rebuild uploads, and a
forced single-brand run always uploads.

Writes `brands` (JSON list), `uploads` (JSON map brand -> upload to TestFlight?),
`any` and `fingerprints` to GITHUB_OUTPUT.
"""
import glob
import json
import os
import subprocess
import sys

import yaml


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


def gram_only(brand, parts):
    """True when the only part that changed since the last build is the in-app gram."""
    old = last_built(brand).get("parts") or {}
    if not old or not parts:
        return False  # no comparable marker: treat as a real change
    same = all(old.get(k) == parts.get(k) for k in ("v", "eapp", "contracts", "recipe"))
    return same and old.get("epnd") != parts.get("epnd")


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


def main():
    only = os.environ.get("ONLY", "").strip()
    forced = os.environ.get("FORCED") == "true"
    now = " ".join(os.environ["NOW"].split())
    brands = ios_brands()
    print("brands declaring iOS:", " ".join(brands) or "(none)")
    if only and only not in brands:
        sys.exit(f"brand {only} declares no ios block in its contract")
    priority = priority_list()
    todo, prints, uploads = [], {}, {}
    for b in brands:
        if only and b != only:
            continue
        try:
            rebuild, fingerprint, parts = plan(b, now)
        except subprocess.CalledProcessError:
            # One brand whose contract is broken (elastic: its app-icon file is
            # missing) must not stop every other iOS brand from building. A run
            # asked for that brand alone still fails.
            if only:
                raise
            print(f"::error::{b}: build plan failed (contract problem); skipped this run")
            continue
        prints[b] = {"fingerprint": fingerprint, "parts": parts}
        if forced or rebuild:
            todo.append(b)
            # Scheduled runs: a gram-only change to a non-priority brand is built and
            # released but not uploaded. Forced runs always upload.
            skip_upload = (not forced) and b not in priority and gram_only(b, parts)
            uploads[b] = not skip_upload
            if skip_upload:
                print(f"{b}: only the in-app gram changed; built for the release, TestFlight upload skipped")
        else:
            print(b, "unchanged since its last build; skipping")
    # Priority brands first (in the file's order), then the rest alphabetically.
    todo.sort(key=lambda b: (priority.index(b), b) if b in priority else (len(priority), b))
    print("building:", todo)
    with open(os.environ["GITHUB_OUTPUT"], "a") as o:
        o.write("brands=%s\n" % json.dumps(todo))
        o.write("uploads=%s\n" % json.dumps({b: uploads[b] for b in todo}, separators=(",", ":")))
        o.write("any=%s\n" % ("true" if todo else "false"))
        o.write("fingerprints=%s\n" % json.dumps(prints, separators=(",", ":")))


if __name__ == "__main__":
    main()
