"""Give a brand's iOS app the same internal TestFlight testers every other app has.

A new brand's App Store record starts with no TestFlight group, so its builds
reach nobody. After an upload, build-eapp-ios.yml runs this: if the app has
no internal group, it is given one shaped like the account's existing ones
(same name, automatic distribution of every build) with the union of their
testers. An app that already has an internal group is left alone, so a
hand-made change is never undone.

Needs ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8 and BUNDLE_ID in the environment
(BUNDLE_ID "*" = every app on the account).
"""
import os
import sys
import time

import jwt
import requests

API = "https://api.appstoreconnect.apple.com/v1"


def token():
    now = int(time.time())
    return jwt.encode(
        {"iss": os.environ["ASC_ISSUER_ID"], "iat": now, "exp": now + 900, "aud": "appstoreconnect-v1"},
        os.environ["ASC_KEY_P8"],
        algorithm="ES256",
        headers={"kid": os.environ["ASC_KEY_ID"], "typ": "JWT"},
    )


def call(method, path, **kw):
    r = requests.request(method, API + path, headers={"Authorization": "Bearer " + token()}, timeout=60, **kw)
    if r.status_code >= 400:
        sys.exit(f"{method} {path}: {r.status_code} {r.text[:400]}")
    return r.json() if r.text else {}


def internal_groups(app_id):
    groups = call("GET", f"/apps/{app_id}/betaGroups", params={"limit": 200})["data"]
    return [g for g in groups if g["attributes"].get("isInternalGroup")]


def main():
    apps = call("GET", "/apps", params={"limit": 200})["data"]
    if os.environ["BUNDLE_ID"] == "*":
        # Every app on the account (ios-testers.yml): the catch-up for apps
        # whose builds went up before their group was made.
        for app in apps:
            give(app["attributes"]["bundleId"], apps)
        return
    give(os.environ["BUNDLE_ID"], apps)


def give(bundle, apps):
    mine = next((a for a in apps if a["attributes"]["bundleId"] == bundle), None)
    if not mine:
        print(f"no App Store record for {bundle} yet; nothing to do")
        return
    have = internal_groups(mine["id"])
    group = None
    for g in have:
        if call("GET", f"/betaGroups/{g['id']}/betaTesters", params={"limit": 1})["data"]:
            print(f"{bundle} already has internal testers; left as it is")
            return
        group = group or g  # an empty group (an earlier run made it, then failed to fill it)

    # Internal testers are the account's App Store Connect users (the UI's
    # "Add testers" offers exactly those). Copying other apps' tester records
    # does not work: App Store Connect refuses each with 409 "Tester(s) cannot
    # be assigned" (7 Dec 2026). Each user is invited into the group by email.
    name = next((g["attributes"]["name"] for app in apps if app["id"] != mine["id"]
                 for g in internal_groups(app["id"])), None)
    users = [u["attributes"] for u in call("GET", "/users", params={"limit": 200})["data"]
             if u["attributes"].get("allAppsVisible", True)]
    if not users:
        print("the account lists no users who see every app; nothing to do")
        return

    if group is None:
        group = call("POST", "/betaGroups", json={"data": {
            "type": "betaGroups",
            "attributes": {"name": name or "App Store Connect Users", "isInternalGroup": True, "hasAccessToAllBuilds": True},
            "relationships": {"app": {"data": {"type": "apps", "id": mine["id"]}}},
        }})["data"]
    added, refused = 0, []
    for u in users:
        r = requests.post(API + "/betaTesters", headers={"Authorization": "Bearer " + token()}, timeout=60,
                          json={"data": {"type": "betaTesters",
                                         "attributes": {"email": u["username"], "firstName": u.get("firstName") or "",
                                                        "lastName": u.get("lastName") or ""},
                                         "relationships": {"betaGroups": {"data": [{"type": "betaGroups", "id": group["id"]}]}}}})
        if r.status_code < 400:
            added += 1
        else:
            refused.append(u["username"])
            detail = r.json().get("errors", [{}])[0].get("detail", r.text[:200]) if r.text else r.status_code
            print(f"  user {len(refused)}: {r.status_code} {detail}")
    print(f"{bundle}: internal group '{group['attributes']['name']}', {added} testers added, {len(refused)} refused, every build")
    if not added:
        sys.exit(f"{bundle}: no tester could be added")


if __name__ == "__main__":
    main()
