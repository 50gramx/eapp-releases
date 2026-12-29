"""The names an iPhone app carries, and the ones Apple has refused (ITMS-90129).

CFBundleDisplayName  what a person reads under the icon: the contract's
                     brand.ios.display-name, else brand.display-name.
CFBundleName         not shown while a display name is set: the product name with
                     the 50GRAMx prefix, so no two of our apps share one (every
                     brand shipped as "eapp_live" until 29 Dec 2026).

    ios_names.py bundle-name "<product name>"    prints the CFBundleName
    ios_names.py check <Runner.app or Info.plist>  exit 1 on a refused name
    ios_names.py table <contracts folder>        every iOS brand's names
"""
import glob
import json
import os
import plistlib
import sys

FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ios_refused_names.json")
KEYS = ("CFBundleName", "CFBundleDisplayName")
PREFIX = "50GRAMx"


def key(name):
    """Names compare without case or spacing (stricter than Apple is known to be)."""
    return "".join(str(name or "").split()).casefold()


def lists():
    with open(FILE, encoding="utf-8") as f:
        d = json.load(f)
    return {key(r["name"]): r for r in d["refused"]}, {key(n) for n in d["apple_apps"]}


def bundle_name(product):
    product = " ".join(product.split())
    if not product:
        raise ValueError("the brand has no product name")
    return product if key(product).startswith(key(PREFIX)) else "%s %s" % (PREFIX, product)


def names(brand):
    """(CFBundleName, CFBundleDisplayName) of a contract's brand block, as the build sets them
    (eapp-live tool/ci/resolve_contract_delivery.mjs falls back the same way)."""
    display = brand.get("display-name") or brand["id"]
    product = brand.get("product-name") or display
    return bundle_name(str(product)), str((brand.get("ios") or {}).get("display-name") or display)


def refusal(*candidates):
    """Why these names cannot be uploaded, or ''."""
    refused, _ = lists()
    for n in candidates:
        r = refused.get(key(n))
        if r:
            return "Apple refused the name \"%s\" (%s, build %s); set another brand.ios.display-name in the contract" % (
                n, r["code"], r["build"])
    return ""


def app_names(path):
    """[(where, key, name)] from an Info.plist, or from an app with its translated names:
    Apple reads those too."""
    files = [path]
    if os.path.isdir(path):
        files = [os.path.join(path, "Info.plist")] + sorted(glob.glob(os.path.join(path, "*.lproj", "InfoPlist.strings")))
    out = []
    for f in files:
        with open(f, "rb") as h:
            d = plistlib.load(h)
        out += [(os.path.relpath(f, path) if f != path else os.path.basename(f), k, d[k]) for k in KEYS if d.get(k)]
    return out


def check(path):
    found = app_names(path)
    missing = [k for k in KEYS if k not in [f[1] for f in found]]
    if missing:
        print("::error::%s has no %s" % (path, " or ".join(missing)))
        return 1
    _, apple = lists()
    bad = 0
    for where, k, name in found:
        why = refusal(name)
        if why:
            print("::error title=App name refused by Apple::%s %s: %s" % (where, k, why))
            bad = 1
        else:
            print("%s %s: %s" % (where, k, name))
            if key(name) in apple:
                print("::warning title=App name::\"%s\" is also the name of an Apple app; Apple may refuse it (ITMS-90129)" % name)
    return bad


def ios_blocks(root):
    import yaml
    for f in sorted(glob.glob(os.path.join(root, "**", "ethosapps.yaml"), recursive=True)):
        with open(f, encoding="utf-8") as h:
            for e in yaml.safe_load(h) or []:
                b = e.get("brand") if isinstance(e, dict) else None
                if isinstance(b, dict) and isinstance(b.get("ios"), dict):
                    yield b


def main(argv):
    if len(argv) != 2 or argv[0] not in ("bundle-name", "check", "table"):
        sys.exit(__doc__)
    if argv[0] == "bundle-name":
        print(bundle_name(argv[1]))
        return 0
    if argv[0] == "check":
        return check(argv[1])
    refused, apple = lists()
    for b in ios_blocks(argv[1]):
        bundle, display = names(b)
        state = "refused" if refusal(bundle, display) else "Apple app name" if key(display) in apple else "ok"
        print("%s | %s | %s | %s" % (b["id"], bundle, display, state))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
