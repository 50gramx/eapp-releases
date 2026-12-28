#!/usr/bin/env bash
# Runs one check for a PRIVATE repo whose workflow log is PUBLIC (this repo is public).
# The full output goes to a file on the runner, which is deleted with the runner.
# Printed to the log: the verdict, counts per severity, failing test NAMES with file:line,
# and file:line references. No source text and no assertion values.
# Usage: quiet-run.sh <label> <command...>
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
  echo "$label: severity counts: errors=$(grep -cE ' error • ' "$log") warnings=$(grep -cE ' warning • ' "$log") infos=$(grep -cE ' info • ' "$log")"
  # Failing tests: names and their file:line only (flutter prints '[E]' on failed test lines).
  grep -E '\[E\]' "$log" | sed -E 's/^[0-9:]+ //' | sed -E 's/^\+[0-9]+( -[0-9]+)?: //' | sort -u | head -60 | sed "s/^/$label: failing test: /"
  # On GitHub, flutter's reporter prints a cross before a failed test instead of '[E]'.
  # Only its own lines, '❌ <path>_test.dart: <name> (failed)': the app's log lines start with a cross too.
  grep -E '^(::group::)?❌ [^[ ]*_test\.dart: .*\(failed\)$' "$log" | sed -E 's/^::group:://; s/ \((failed|skipped)[^)]*\)$//' | sort -u | head -60 | sed "s/^/$label: failing test: /"
  grep -oE '[A-Za-z0-9_./-]+_test\.dart [0-9]+:[0-9]+' "$log" | sort -u | head -60 | sed "s/^/$label: test file:line: /"
  echo "$label: file:line references (source text withheld):"
  grep -oE '[A-Za-z0-9_./-]+\.(dart|go|mjs|js|rb|ts|swift|kt)(:| )[0-9]+' "$log" | sort -u | head -100
fi
echo "$label: lines captured: $(wc -l <"$log")"
rm -f "$log"
exit "$rc"
