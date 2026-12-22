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

# PRIORITY AND THROTTLE (22 Dec 2026). One run used to send about 165 platform
# builds (every brand x Android, Linux, macOS, Windows) onto the shared runners
# at once, and build-epnd and web queued behind them for hours. Now web goes
# first (pass 1). Platform builds (pass 2) are dispatched only when no build-epnd
# or web run is queued or running, and only while fewer than PLATFORM_MAX_ACTIVE
# platform runs are queued or running. A wait is polled once a minute and capped
# at WAIT_MAX_SECONDS, after which the dispatch goes ahead, so a stuck run cannot
# stop the cadence for good.
PLATFORM_MAX_ACTIVE="${PLATFORM_MAX_ACTIVE:-4}"
WAIT_MAX_SECONDS="${WAIT_MAX_SECONDS:-10800}"
waited=0

active_runs() { # WORKFLOW_FILE -> queued + in-progress runs (0 if the lookup fails)
  local st c total=0
  for st in queued in_progress; do
    c=$(gh run list --repo "$GITHUB_REPOSITORY" --workflow "$1" --status "$st" --limit 100 --json databaseId --jq 'length' 2>/dev/null || echo 0)
    total=$((total + ${c:-0}))
  done
  echo "$total"
}

platform_full() {
  local wf total=0
  for wf in build-eapp-android.yml build-eapp-linux.yml build-eapp-macos.yml build-eapp-windows.yml; do
    total=$((total + $(active_runs "$wf")))
  done
  [ "$total" -ge "$PLATFORM_MAX_ACTIVE" ]
}

priority_busy() {
  [ "$(active_runs build-epnd.yml)" -gt 0 ] || [ "$(active_runs build-eapp-web.yml)" -gt 0 ]
}

wait_for_platform_slot() {
  while priority_busy || platform_full; do
    if [ "$waited" -ge "$WAIT_MAX_SECONDS" ]; then
      echo "waited ${waited}s for a free platform slot; dispatching anyway"
      return 0
    fi
    sleep 60
    waited=$((waited + 60))
  done
}

for pass in web platforms; do
  while read -r brand platform; do
    [ -z "${brand:-}" ] && continue
    if [ "$pass" = web ]; then
      [ "$platform" = web ] || continue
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
    [ "$platform" = web ] && continue
    if [ "$platform" = ios ]; then
      skipped=$((skipped + 1))
      continue
    fi
    plan "$brand" "$platform" "$CHANNEL" "$ALSO_LIST"
    if [ "$ACTION" != skip ] || [ "$ANY" = true ]; then
      wait_for_platform_slot
      dispatch "$brand" "$platform" "$CHANNEL" "$ALSO"
    else
      skipped=$((skipped + 1))
    fi
  done < "$PAIRS_FILE"
done

summary "### Cadence gate ($CHANNEL${ALSO:+, also $ALSO})"
summary "- dispatched: $dispatched"
summary "- skipped (fingerprint unchanged, nothing to promote): $skipped"
summary "- gate errors (dispatched as before): $gate_errors"
summary "- waited for a free platform slot: ${waited}s"
summary "- dispatch errors: $failed"
[ "$failed" -eq 0 ]
