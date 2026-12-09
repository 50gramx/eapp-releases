#!/usr/bin/env python3
"""Static checks for scripts/epnd-autoupdate.ps1. Reads the file; never runs it.

Enforces the properties the Windows updater depends on so they cannot silently
regress:
  - pure ASCII (the build and the self-update both refuse anything else)
  - no unbounded download: Invoke-WebRequest is banned (downloads go through
    Invoke-Bounded, curl.exe --max-time); Invoke-RestMethod must carry -TimeoutSec
  - no direct "& $Bin" call, which could block (use a bounded Start-Process)
  - the body returns codes; only the top level calls exit, and the self-update
    runs in the finally block so every exit reaches it
  - exactly one writer of ExecutionTimeLimit for the updater task
"""
import re
import sys

PATH = sys.argv[1] if len(sys.argv) > 1 else "scripts/epnd-autoupdate.ps1"


def main():
    raw = open(PATH, "rb").read()
    problems = []
    if any(b > 127 for b in raw):
        problems.append("file is not pure ASCII")
    text = raw.decode("ascii", "replace").replace("\r\n", "\n")

    code = "\n".join(l for l in text.split("\n") if not l.lstrip().startswith("#"))
    if re.search(r"\bInvoke-WebRequest\b", code):
        problems.append("unbounded Invoke-WebRequest call (use Invoke-Bounded)")
    for line in code.split("\n"):
        if re.search(r"\bInvoke-RestMethod\b", line) and "-TimeoutSec" not in line:
            problems.append("Invoke-RestMethod without -TimeoutSec: " + line.strip())
    if re.search(r"&\s*\$Bin\b", code):
        problems.append("direct '& $Bin' call (use a bounded Start-Process)")

    m = re.search(r"function Invoke-EpndUpdate \{(.*?)\n\}\n", text, re.S)
    if not m:
        problems.append("Invoke-EpndUpdate function not found")
    else:
        body = m.group(1)
        if re.search(r"^\s*exit\b", body, re.M):
            problems.append("exit inside Invoke-EpndUpdate (must return a code)")
        if re.search(r"^\s*Update-Self\b", body, re.M):
            problems.append("Update-Self called inside the body (it must run in finally)")

    fin = re.search(r"\} finally \{(.*?)\}\nexit \$rc", text, re.S)
    if not fin or "Update-Self" not in fin.group(1):
        problems.append("Update-Self is not called from the finally block")

    writers = re.findall(r"ExecutionTimeLimit\s*=", code)
    if len(writers) != 1:
        problems.append("expected exactly one ExecutionTimeLimit assignment, found %d" % len(writers))

    if problems:
        for p in problems:
            print("FAIL:", p)
        return 1
    print("ok: %s passes the static checks" % PATH)
    return 0


if __name__ == "__main__":
    sys.exit(main())
