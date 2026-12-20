#!/usr/bin/env bash
# CADENCE GATE. Decides, once per brand/platform pair, whether the platform
# build workflow is dispatched at all.
#
# It runs the SAME build-plan.mjs the build workflows run in their `check`
# job, so there is one definition of "what a build is made of" and one
# marker check. Before this gate, the dispatcher sent every pair every day
# and each run then queued, checked out and skipped. Now a pair is
# dispatched only when build-plan says `build` (nobody built this fingerprint
# for this channel) or has promotions to another due channel. A `skip` with
# no promotions is not dispatched.
#
# Nothing is recorded by the dispatcher. The build workflows write
# data/last-built markers only on success, so a failed build is retried by
# the next day's dispatch and a successful one is not.
#
# A gate error (build-plan exits non-zero) does not stop the loop. That pair
# is dispatched exactly as before this gate existed, and its build workflow's
# own check reports the real error. A failed `gh workflow run` is counted, and
# the script fails at the end only if a dispatch failed.
#
# iOS IS NEVER DISPATCHED FROM HERE (20 Dec 2026). A dispatch with brand_id is a
# FORCED iOS run, and a forced run uploads to TestFlight at once. The cadence sent
# every iOS brand that way at 07:41 UTC (31 runs in a minute) and used Apple's daily
# upload limit. build-eapp-ios.yml builds iOS on its own 15-minute schedule, through
# the upload budget (.github/apple_budget.py, .github/ios_brands.py), so iOS pairs
# are counted as skipped here.
#
# Inputs (environment): CHANNEL, ALSO (comma list), PAIRS_FILE (lines
# "brand platform"), EAPP_DIR, CONTRACTS_DIR, EAPP_SHA, CONTRACTS_SHA,
# EPND_STATE. Runs from the eapp-releases checkout root. GH_TOKEN for dispatch.
set -euo pipefail

: "${CHANNEL:?CHANNEL is required}"
: "${PAIRS_FILE:?PAIRS_FILE is required}"
: "${EAPP_DIR:?EAPP_DIR is required}"
: "${CONTRACTS_DIR:?CONTRACTS_DIR is required}"
: "${EAPP_SHA:?EAPP_SHA is required}"
: "${CONTRACTS_SHA:?CONTRACTS_SHA is required}"
: "${EPND_STATE:?EPND_STATE is required}"
ALSO="${ALSO:-}"
ALSO_LIST="${ALSO//,/ }"
LEGACY="$EAPP_SHA $CONTRACTS_SHA $EPND_STATE"

dispatched=0
skipped=0
gate_errors=0
failed=0

summary() {
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    printf '%s\n' "$*" >> "$GITHUB_STEP_SUMMARY"
  fi
  echo "$*"
}

# plan BRAND PLATFORM CHANNEL ALSO -> sets ACTION and ANY
plan() {
  local out err extra=()
  out=$(mktemp)
  err=$(mktemp)
  # Web never promotes (its own check skips what is built); same as its check job.
  if [ "$2" = web ]; then extra=(--promotable false); fi
  if GITHUB_OUTPUT="$out" node .github/scripts/build-plan.mjs \
    --brand "$1" --platform "$2" --channel "$3" --also "$4" \
    --eapp "$EAPP_DIR" --contracts "$CONTRACTS_DIR" \
    --workflow ".github/workflows/build-eapp-$2.yml" \
    --epnd-state "$EPND_STATE" --legacy "$LEGACY" \
    ${extra[@]+"${extra[@]}"} >/dev/null 2>"$err"; then
    ACTION=$(sed -n 's/^action=//p' "$out")
    ANY=$(sed -n 's/^any_promotions=//p' "$out")
  else
    gate_errors=$((gate_errors + 1))
    echo "gate error for $1/$2/$3, dispatching as before: $(head -c 200 "$err" | tr '\n' ' ')"
    ACTION=error
    ANY=true
  fi
  rm -f "$out" "$err"
}

dispatch() { # BRAND PLATFORM CHANNEL ALSO
  local wf="build-eapp-$2.yml"
  echo "-> $wf brand_id=$1 channel=$3 also=${4:-none} (action=$ACTION any_promotions=$ANY)"
  if [ "$2" = web ] || [ "$2" = ios ]; then
    # web and ios take no also_channels (ios builds on its own 15-minute schedule;
    # sending it failed every iOS dispatch with HTTP 422 and the cadence run, 13 Dec 2026).
    gh workflow run "$wf" -f brand_id="$1" -f release_channel="$3" || failed=$((failed + 1))
  else
    gh workflow run "$wf" -f brand_id="$1" -f release_channel="$3" -f also_channels="$4" || failed=$((failed + 1))
  fi
  dispatched=$((dispatched + 1))
}

while read -r brand platform; do
  [ -z "${brand:-}" ] && continue
  if [ "$platform" = web ]; then
    # Web is dispatched per due channel (as before); each channel is gated on its own.
    for ch in $CHANNEL $ALSO_LIST; do
      plan "$brand" web "$ch" ""
      if [ "$ACTION" = build ] || [ "$ACTION" = error ]; then
        dispatch "$brand" web "$ch" ""
      else
        skipped=$((skipped + 1))
      fi
    done
    continue
  fi
  if [ "$platform" = ios ]; then
    skipped=$((skipped + 1))
    continue
  fi
  plan "$brand" "$platform" "$CHANNEL" "$ALSO_LIST"
  if [ "$ACTION" != skip ] || [ "$ANY" = true ]; then
    dispatch "$brand" "$platform" "$CHANNEL" "$ALSO"
  else
    skipped=$((skipped + 1))
  fi
done < "$PAIRS_FILE"

summary "### Cadence gate ($CHANNEL${ALSO:+, also $ALSO})"
summary "- dispatched: $dispatched"
summary "- skipped (fingerprint unchanged, nothing to promote): $skipped"
summary "- gate errors (dispatched as before): $gate_errors"
summary "- dispatch errors: $failed"
[ "$failed" -eq 0 ]
