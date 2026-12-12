#!/usr/bin/env bash
# Runs one check for a PRIVATE repo whose workflow log is PUBLIC (this repo is public).
# The full output goes to a file on the runner, which is deleted with the runner.
# Only the verdict, pass/fail counts and file:line references reach the log: no source
# text, no assertion values, no test names. Usage: quiet-run.sh <label> <command...>
set -uo pipefail
label=$1; shift
log=$(mktemp)
"$@" >"$log" 2>&1
rc=$?
if [ "$rc" -eq 0 ]; then
  echo "$label: PASS"
  grep -oE '\+[0-9]+( -[0-9]+)?: (All tests passed!|Some tests failed\.)' "$log" | tail -1
else
  echo "$label: FAIL (exit $rc)"
  echo "$label: failure counts: $(grep -cE -- '--- FAIL|^FAIL|\[E\]|Some tests failed|panic:|^ *error • |^ *(warning|info) • ' "$log")"
  echo "$label: file:line references (source text withheld):"
  grep -oE '[A-Za-z0-9_./-]+\.(dart|go|mjs|js|rb|ts|swift|kt)(:| )[0-9]+' "$log" | sort -u | head -100
fi
echo "$label: lines captured: $(wc -l <"$log")"
rm -f "$log"
exit "$rc"
