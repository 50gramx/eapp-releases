// Rebuilds data/founders.json purely as a function of data/nodes/*.json (and
// each node's data/nodes/<name>.history.jsonl). Because the output is fully
// derived, the CI loop can safely re-run this after syncing to origin — no
// merge conflicts, ever (see aggregate-founders.yml).
//
// Honesty fixes (see repo task notes): this file used to (a) filter to
// class === 'founder' only, dropping every community/keeper node; (b) surface
// each node's raw process `uptime_seconds`, which resets to ~0 on every
// auto-update restart, as "cumulative uptime"; and (c) label one box's local
// counters as network totals. All three are fixed below. Every number this
// script emits is still a SELF-REPORT from the node's own daemon — there is
// no independent verification — and every card on the page must say so.
import { buildMachines, MACHINES_PATH, readMachines } from './machines.mjs';
import { readFileSync, writeFileSync, readdirSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { writeJsonStable } from './stable-write.mjs';
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto';
import { buildSeasons, writeSeasons, readSeasons, readCurrent } from './seasons.mjs';
import { buildValueTable, TABLE_PATH } from './value-table.mjs';
import { mergeRunArchive, readRunArchive, RUN_ARCHIVE_PATH } from './run-archive.mjs';
import { readMarket } from './market.mjs';
import { fileModelsByCatalog } from './model-filing.mjs';
import { labelFor, loadDirectory } from './region-labels.mjs';

// readFleetNodes merges every collector's fleet snapshot (data/nodes/*.fleet.json)
// into one list of telemetry nodes, newest record per node_did.
// fleetNodeByDID indexes the collector's fleet snapshot by node DID, so any
// surface that already knows a DID can reach that gram's own record without
// re-reading the directory.
const fleetNodeByDID = new Map();

// fleetNode answers for one DID, reading the snapshots on first use. Lazy
// because the communities are built before the seasons are, and neither should
// have to know which of them ran first.
function fleetNode(did) {
  if (fleetNodeByDID.size === 0) readFleetNodes();

  return fleetNodeByDID.get(did) || null;
}

function readFleetNodes() {
  const byDID = new Map();
  if (!existsSync(NODES_DIR)) return [];
  for (const f of readdirSync(NODES_DIR).filter((f) => f.endsWith('.fleet.json'))) {
    let snap;
    try { snap = JSON.parse(readFileSync(`${NODES_DIR}/${f}`, 'utf8')); } catch { continue; }
    for (const n of snap?.nodes || []) {
      if (!n?.node_did) continue;
      // WHEN THE COLLECTOR LOOKED, carried with the row. Presence is computed
      // against this rather than against the aggregate's own clock: a snapshot
      // an hour old would otherwise report every gram in it as offline for an
      // hour, including the ones that were online when it was taken.
      n.snapshot_at = snap.generated_at || null;
      const prev = byDID.get(n.node_did);
      if (!prev || String(n.last_seen || '') > String(prev.last_seen || '')) {
        byDID.set(n.node_did, n);
        fleetNodeByDID.set(n.node_did, n);
      }
    }
  }
  return [...byDID.values()];
}

const NODES_DIR = 'data/nodes';
// What the published data/ directory may weigh before this run says so out loud.
// See the check at the end of main() for why a warning and not a failure.
const PUBLISH_BUDGET_BYTES = 5_000_000;
const CLOUD_RATE_USD_PER_1M = 10; // transparent cloud-equivalent rate for displaced-cost estimate
// The reporter timer runs every 15 minutes (report-bootstrap-status.timer).
// Used only as a cap on how long a single online->online gap between two
// heartbeats may count toward lifetime uptime (see lifetimeUptimeSeconds).
const EXPECTED_HEARTBEAT_INTERVAL_SEC = 15 * 60;
// The metered resource nets, and nothing else. Mirrors proofsnapshot.resourceTypes
// in epn-daemon and epn-protocol's ResourceVector — three places that must agree,
// because this list decides what the site presents as capacity a region contributes.
//
// speech_asr/speech_tts were briefly added here and must not come back. A speech
// engine is a model being served: its evidence is task-typed model evidence, its
// metering is inference metering, and a realtime-factor RATIO cannot be summed into
// the "aggregate = sum of verified signed node results" this file publishes per
// resource type. See proofsnapshot.resourceTypes for the full reasoning.
const RESOURCE_TYPES = ['network', 'inference', 'cpu', 'mem', 'storage', 'gpu', 'energy'];

/**
 * True when a resource type is one of the metered nets.
 *
 * Used to scrub records that a previous run published under a type this list no
 * longer recognises. The merges below are high-water marks by design — they hold a
 * signed best until something beats it — which means a type published in error
 * would otherwise be carried forward forever, long after the daemon stopped
 * producing it. A resource that is no longer a resource is not a regression to
 * protect; it is a retraction to honour.
 */
function isResourceType(type) {
    return RESOURCE_TYPES.includes(type);
}
const COMMISSIONING_STATUS = 'configured_not_yet_benchmarked';

// ── WHICH WAY IS "BEST", AND WHAT MAY BE ONE ─────────────────────────────────
//
// Every best was "highest verified value". For energy -- joules per token --
// higher is WORSE, so the most wasteful gram was published as every region's
// best and as the network's (125 J/token beating 9). And a joules-per-token
// figure was summed across grams into a network "aggregate", which is a sum of
// ratios and means nothing.
//
// Energy figures also carry a tier (verified > sensor > modelled; none on
// figures signed before tiers existed). A better tier always wins; within one,
// fewer joules per token wins. A retired unit (gpu in "percent", the idle
// utilisation sample retired 2026-09-12) is never a best again.

/** True for resources where a smaller value is better. */
export function lowerIsBetter(type) {
  return type === 'energy';
}

/** True for resources whose values may be summed into a network total. */
export function summable(type) {
  return type !== 'energy';
}

const RETIRED_UNITS = { gpu: ['percent'] };

/** True for a record under a unit its resource no longer signs. */
export function isRetiredRecord(type, unit) {
  return (RETIRED_UNITS[type] || []).includes(unit);
}

const TIER_RANK = { verified: 3, sensor: 2, modelled: 1 };

/** The energy tier a signed result states; null when it predates tiers. */
export function energyTierOf(result) {
  const t = result?.extra?.tier;
  return typeof t === 'string' && TIER_RANK[t] ? t : null;
}

/**
 * Whether cand ({value, tier}) should replace held as a resource's best.
 * Energy: better tier, else lower value. Everything else: higher value.
 */
export function betterBest(type, held, cand) {
  if (!cand) return false;
  if (!held) return true;
  if (type === 'energy') {
    const a = TIER_RANK[held.tier] || 0;
    const b = TIER_RANK[cand.tier] || 0;
    if (a !== b) return b > a;
    return Number(cand.value) < Number(held.value);
  }
  return Number(cand.value) > Number(held.value);
}

/**
 * Whether a HELD best (from a previous run) may be carried forward.
 *
 * Bests are high-water marks, so a record chosen under a wrong rule would be
 * held forever. Two are retracted: a retired unit, and an energy best with no
 * tier -- every one of those was picked as the HIGHEST joules per token, i.e.
 * the worst, from modelled figures. They are re-derived from this run's
 * signed results by the corrected rule; a region with none this run shows
 * none, rather than the worst figure it ever saw.
 */
export function keepHeldBest(type, best) {
  if (!isResourceType(type) || !best) return false;
  if (isRetiredRecord(type, best.unit)) return false;
  if (type === 'energy' && !best.tier) return false;
  return true;
}

/** A bests map with every best that may not be carried forward removed. */
function scrubHeldBests(bests) {
  return Object.fromEntries(Object.entries(bests || {}).filter(([type, b]) => keepHeldBest(type, b)));
}

const itemBestKey = (item) => ({ value: item.signed_result.result.value, tier: energyTierOf(item.signed_result.result) });

// ---------------------------------------------------------------------------
// Pure functions (unit-tested by aggregate-founders.test.mjs) — no fs access.
// ---------------------------------------------------------------------------

/**
 * Lifetime/availability uptime derived from a node's append-only heartbeat
 * history, robust to auto-update restarts (which reset the process's own
 * uptime_seconds to ~0) and to missed heartbeats (gaps).
 *
 * Formula: walk consecutive heartbeat pairs in time order. For each pair,
 * count the wall-clock delta between them toward lifetime uptime ONLY if
 * both heartbeats reported online AND the gap is no more than 2x the
 * expected reporting interval. The 2x cap means a missed heartbeat or two
 * (reporter hiccup) still counts, but a multi-hour/day gap (box was down,
 * network was cut, reporter itself died) does NOT get silently credited as
 * uptime just because the node came back online afterward — that gap is
 * simply excluded rather than guessed at.
 *
 * This intentionally ignores each heartbeat's self-reported uptime_seconds
 * entirely: that field resets on every restart and would undercount lifetime
 * uptime across a fleet that auto-updates every 15 minutes' worth of drift.
 */
export function lifetimeUptimeSeconds(history, expectedIntervalSec = EXPECTED_HEARTBEAT_INTERVAL_SEC) {
  if (!Array.isArray(history) || history.length < 2) return 0;
  const sorted = [...history].sort((a, b) => new Date(a.t) - new Date(b.t));
  let total = 0;
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    const dt = (new Date(cur.t) - new Date(prev.t)) / 1000;
    if (!(dt > 0)) continue;
    if (prev.online && cur.online && dt <= expectedIntervalSec * 2) {
      total += dt;
    }
  }
  return Math.round(total);
}

/** Fraction (0-100) of recorded heartbeats that were online. Gap-robust by
 * construction: it counts heartbeats, not time, so a long gap with no
 * heartbeats at all simply contributes no samples either way. */
export function availabilityPct(history) {
  if (!Array.isArray(history) || history.length === 0) return null;
  const online = history.filter((h) => h.online).length;
  return +((online / history.length) * 100).toFixed(1);
}

/** Earliest heartbeat timestamp, i.e. first-seen time for this node. */
export function firstSeenAt(history) {
  if (!Array.isArray(history) || history.length === 0) return null;
  return history.reduce((min, h) => (!min || new Date(h.t) < new Date(min) ? h.t : min), null);
}

/** Sums one counter field across every node's LATEST snapshot. Missing/zero
 * fields count as 0 — a node that has never reported a counter must not
 * silently break the network total. */
export function sumField(nodes, field) {
  return nodes.reduce((a, n) => a + (Number(n[field]) || 0), 0);
}

/**
 * Merges every node's history into a single network-wide "peers online over
 * time" trend. At each event (any node's heartbeat), the network total is
 * the sum of the most-recently-known peer count for every node (a node's
 * count only updates when ITS heartbeat arrives; nodes that haven't reported
 * yet contribute 0, not undefined). Downsampled evenly to at most `maxPoints`
 * so the page's sparkline stays cheap to render over months of history.
 */
export function mergePeerTrend(nodeHistories, maxPoints = 60) {
  const events = [];
  for (const [name, history] of Object.entries(nodeHistories)) {
    for (const h of history) {
      events.push({ node: name, t: h.t, peers: Number(h.peers) || 0 });
    }
  }
  events.sort((a, b) => new Date(a.t) - new Date(b.t));

  const last = {};
  const trend = [];
  for (const e of events) {
    last[e.node] = e.peers;
    const total = Object.values(last).reduce((a, v) => a + v, 0);
    trend.push({ t: e.t, peers_online_total: total });
  }

  if (trend.length <= maxPoints) return trend;
  // FIXED TIME BUCKETS, NOT EVEN STEPS. Sampling every (length / maxPoints)-th
  // event moved every past point each time one event was added: the history
  // rewrote itself every 15 minutes (15 Nov 2026: a point dated 2026-10-19 13:46
  // became 14:01 on the next run). Each bucket on a fixed clock grid keeps its
  // last event, so a past bucket never changes; only the newest one moves. The
  // bucket is the smallest step on a fixed ladder that fits maxPoints, so it
  // changes only when the history crosses a whole rung.
  const firstAt = Date.parse(trend[0].t);
  const lastAt = Date.parse(trend[trend.length - 1].t);
  const HOUR = 3600e3;
  const ladder = [HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, 24 * HOUR, 48 * HOUR, 7 * 24 * HOUR, 14 * 24 * HOUR, 28 * 24 * HOUR];
  const bucket = ladder.find((b) => Math.floor(lastAt / b) - Math.floor(firstAt / b) + 1 <= maxPoints) || ladder[ladder.length - 1];
  const byBucket = new Map();
  for (const p of trend) {
    const at = Date.parse(p.t);
    if (!Number.isFinite(at)) continue;
    byBucket.set(Math.floor(at / bucket), p); // events are sorted: the last one wins
  }
  return [...byBucket.values()];
}

function marker(resourceType) {
  return {
    resource_type: resourceType,
    status: COMMISSIONING_STATUS,
    label: 'configured, not-yet-benchmarked',
    note: 'No verified signed benchmark has been reported for this resource type yet.',
  };
}

function signatureBuffer(signature) {
  if (typeof signature === 'string') return Buffer.from(signature, 'base64');
  if (Array.isArray(signature)) return Buffer.from(signature);
  return Buffer.alloc(0);
}

function sortObject(value) {
  if (Array.isArray(value)) return value.map(sortObject);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortObject(value[key])]));
}

function payloadBuffer(sr, payloadB64) {
  if (payloadB64) return Buffer.from(payloadB64, 'base64');
  const r = sr?.result;
  if (!r) return Buffer.alloc(0);
  const out = {
    metric: r.metric,
    value: r.value,
    unit: r.unit,
    ts: r.ts,
    node_did: r.node_did,
  };
  if (r.extra && Object.keys(r.extra).length > 0) {
    out.extra = sortObject(r.extra);
  }
  return Buffer.from(JSON.stringify(out));
}

function publicKeyFromDID(did) {
  const prefix = 'did:epn:';
  if (!did || !did.startsWith(prefix)) {
    throw new Error('missing did:epn public key');
  }
  const raw = Buffer.from(did.slice(prefix.length), 'hex');
  const libp2pEd25519Prefix = Buffer.from([0x00, 0x24, 0x08, 0x01, 0x12, 0x20]);
  if (raw.length !== libp2pEd25519Prefix.length + 32 || !raw.subarray(0, libp2pEd25519Prefix.length).equals(libp2pEd25519Prefix)) {
    throw new Error('unsupported DID public-key encoding');
  }
  const ed25519Raw = raw.subarray(libp2pEd25519Prefix.length);
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  return createPublicKey({ key: Buffer.concat([spkiPrefix, ed25519Raw]), format: 'der', type: 'spki' });
}

// The outer `result` object (r) is untrusted until we confirm it is exactly
// what the signature covers: a valid signature over SOME payload proves
// nothing about r.value if r itself can diverge from that payload. This
// guards against a tampered/re-labeled envelope that keeps an old, validly
// signed payload_b64 but reports a different value/metric/unit/node_did in
// the outer result — which would otherwise sum or "win best" on a forged
// number despite carrying a real signature.
function payloadMatchesResult(payload, r) {
  let decoded;
  try {
    decoded = JSON.parse(payload.toString('utf8'));
  } catch {
    return false;
  }
  if (decoded.metric !== r.metric) return false;
  if (Number(decoded.value) !== Number(r.value)) return false;
  if (decoded.unit !== r.unit) return false;
  if (decoded.node_did !== r.node_did) return false;
  if (decoded.ts !== undefined && r.ts !== undefined && decoded.ts !== r.ts) return false;
  const decodedExtra = decoded.extra ? JSON.stringify(sortObject(decoded.extra)) : '';
  const rExtra = r.extra ? JSON.stringify(sortObject(r.extra)) : '';
  if (decodedExtra !== rExtra) return false;
  return true;
}

export function verifySignedResult(sr, payloadB64 = '') {
  try {
    const r = sr?.result;
    if (!r?.node_did || !r.metric || typeof r.value !== 'number' || !r.unit) {
      return { ok: false, reason: 'missing result fields' };
    }
    const sig = signatureBuffer(sr.signature);
    if (sig.length === 0) {
      return { ok: false, reason: 'missing signature' };
    }
    const payload = payloadBuffer(sr, payloadB64);
    if (payload.length === 0) {
      return { ok: false, reason: 'missing signing payload' };
    }
    if (!payloadMatchesResult(payload, r)) {
      return { ok: false, reason: 'result does not match signed payload' };
    }
    const pub = publicKeyFromDID(r.node_did);
    const ok = verifySignature(null, payload, pub, sig);
    return {
      ok,
      reason: ok ? 'verified' : 'signature invalid',
      payload_sha256: createHash('sha256').update(payload).digest('base64'),
      // The EXACT bytes the node signed, and only when the node actually
      // published them. Never the reconstruction from payloadBuffer's fallback:
      // a consumer that re-serializes `result` in JavaScript cannot reproduce
      // Go's int64 nanosecond `ts` (it exceeds 2^53, so JSON.parse rounds it),
      // and would report a valid signature as invalid on roughly a fifth of
      // real records. Publishing these bytes is what lets a browser verify at
      // all; publishing a guess at them would manufacture false tampering
      // alarms on honest measurements, which is worse than publishing nothing.
      payload_b64: payloadB64 || '',
    };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

function proofSnapshotOf(node) {
  return node?.proof_snapshot || node?.proofSnapshot || null;
}

// collectSignedResultsFrom pulls every signed benchmark candidate out of a
// list of { name, proof_snapshot } entries. Shared by self-reported nodes
// (data/nodes/<name>.json) and DHT-fetched peer snapshots (mesh views) —
// both carry the identical proofsnapshot.Snapshot shape from the daemon.
function collectSignedResultsFrom(entries) {
  const out = [];
  for (const { name, proof_snapshot } of entries) {
    const resources = proof_snapshot?.resources || {};
    const network = resources.network;
    if (network?.result) {
      out.push({
        node_name: name || null,
        resource_type: 'network',
        model: null,
        signed_result: network.result,
        payload_b64: network.signing_payload_b64 || '',
      });
    }
    const inference = resources.inference;
    const modelPayloads = inference?.model_signing_payloads || {};
    for (const [model, signedResult] of Object.entries(inference?.models || {})) {
      out.push({
        node_name: name || null,
        resource_type: 'inference',
        model,
        signed_result: signedResult,
        payload_b64: modelPayloads[model] || '',
      });
    }
    for (const resourceType of RESOURCE_TYPES) {
      if (resourceType === 'network' || resourceType === 'inference') continue;
      const proof = resources[resourceType];
      if (proof?.result) {
        out.push({
          node_name: name || null,
          resource_type: resourceType,
          model: null,
          signed_result: proof.result,
          payload_b64: proof.signing_payload_b64 || '',
        });
      }
    }
  }
  return out;
}

function collectSignedResults(nodes) {
  return collectSignedResultsFrom(nodes.map((node) => ({ name: node.name, proof_snapshot: proofSnapshotOf(node) })));
}

// collectMeshSignedResults pulls signed benchmarks out of every peer's
// DHT-fetched proof snapshot across all reporters' mesh views (data/nodes/
// *.mesh.json). This is how a peer's benchmarks reach network.json/bests.json
// even when that peer isn't itself running the bootstrap reporter — any
// founder that saw it on the DHT carries its signed proof forward. The same
// physical node's result can appear in multiple reporters' mesh views (and in
// its own self-report); buildProofOutputs dedupes by (node_did, resource_type,
// model) after verification so it is never double-counted.
function collectMeshSignedResults(meshViews) {
  const entries = [];
  for (const view of meshViews) {
    if (!view || !Array.isArray(view.nodes)) continue;
    for (const n of view.nodes) {
      if (!n || !n.proof_snapshot) continue;
      entries.push({ name: null, proof_snapshot: n.proof_snapshot });
    }
  }
  return collectSignedResultsFrom(entries);
}

// dedupeVerified keeps one verified result per (node_did, resource_type,
// model) — the one with the newest result.ts — so a benchmark seen via the
// node's own self-report AND via one or more reporters' mesh views (DHT
// republication) is only ever counted once in aggregate/best.
function dedupeVerified(verified) {
  const byKey = new Map();
  for (const item of verified) {
    const r = item.signed_result.result;
    const key = `${r.node_did}|${item.resource_type}|${item.model || ''}`;
    const existing = byKey.get(key);
    if (!existing || (Number(r.ts) || 0) > (Number(existing.signed_result.result.ts) || 0)) {
      byKey.set(key, item);
    }
  }
  return [...byKey.values()];
}

function bestRecord(candidate, verification) {
  const r = candidate.signed_result.result;
  return {
    status: 'signed',
    resource_type: candidate.resource_type,
    model: candidate.model || r.extra?.model || undefined,
    metric: r.metric,
    value: r.value,
    unit: r.unit,
    // How an energy figure was obtained (verified/sensor/modelled), so a
    // merge can rank it and a reader can see it; absent on other resources.
    tier: candidate.resource_type === 'energy' ? energyTierOf(r) || undefined : undefined,
    node_did: r.node_did,
    node_name: candidate.node_name,
    ts: r.ts,
    verification: verification.reason,
    payload_sha256: verification.payload_sha256,
    signature: candidate.signed_result.signature,
    hash: candidate.signed_result.hash,
    // The signed bytes, carried through so a READER can verify this record
    // instead of taking our word that we did. Everything needed is now in the
    // published file: these bytes, the signature over them, and the ed25519
    // public key embedded in node_did. Absent when the producing node did not
    // publish its signing payload — in which case a consumer must show the
    // record as unverifiable rather than reconstructing the bytes (see
    // verifySignedResult).
    signing_payload_b64: verification.payload_b64 || undefined,
    signed_result: candidate.signed_result,
  };
}

function emptyAggregate(resourceType) {
  return {
    resource_type: resourceType,
    status: COMMISSIONING_STATUS,
    label: 'configured, not-yet-benchmarked',
    aggregate: null,
    sample_count: 0,
  };
}

export function buildProofOutputs(nodes, generatedAt = new Date().toISOString(), meshViews = []) {
  const verified = [];
  const rejected = [];
  const candidates = [...collectSignedResults(nodes), ...collectMeshSignedResults(meshViews)];
  for (const candidate of candidates) {
    const verification = verifySignedResult(candidate.signed_result, candidate.payload_b64);
    if (verification.ok) {
      verified.push({ ...candidate, verification });
    } else {
      rejected.push({
        node_name: candidate.node_name,
        // Without the DID a rejected result cannot be attributed to the region
        // that produced it — and a region that hides its rejects proves nothing.
        node_did: candidate.signed_result?.result?.node_did || null,
        resource_type: candidate.resource_type,
        model: candidate.model,
        reason: verification.reason,
      });
    }
  }

  const networkResources = Object.fromEntries(RESOURCE_TYPES.map((type) => [type, emptyAggregate(type)]));
  const bestResources = Object.fromEntries(RESOURCE_TYPES.map((type) => [type, marker(type)]));
  const byResource = new Map();
  for (const item of dedupeVerified(verified)) {
    if (!byResource.has(item.resource_type)) byResource.set(item.resource_type, []);
    byResource.get(item.resource_type).push(item);
  }

  for (const resourceType of RESOURCE_TYPES) {
    if (resourceType === 'inference') continue;
    const items = byResource.get(resourceType) || [];
    if (items.length === 0) continue;
    const live = items.filter((item) => !isRetiredRecord(resourceType, item.signed_result.result.unit));
    if (live.length === 0) continue;
    const metric = live[0].signed_result.result.metric;
    const unit = live[0].signed_result.result.unit;
    const values = live.map((item) => Number(item.signed_result.result.value) || 0).sort((a, b) => a - b);
    const value = summable(resourceType)
      ? values.reduce((sum, v) => sum + v, 0)
      : values[Math.floor((values.length - 1) / 2)];
    const best = live.reduce((top, item) => (betterBest(resourceType, itemBestKey(top), itemBestKey(item)) ? item : top), live[0]);
    networkResources[resourceType] = {
      resource_type: resourceType,
      status: 'signed',
      aggregate: summable(resourceType)
        ? {
            strategy: 'sum_of_verified_signed_results',
            metric,
            value: +value.toFixed(6),
            unit,
            sample_count: live.length,
            label: 'sum of verified signed node results',
          }
        : {
            strategy: 'median_of_verified_signed_results',
            metric,
            value: +value.toFixed(6),
            unit,
            sample_count: live.length,
            label: 'median of verified signed node results (a ratio is never summed)',
          },
      sample_count: live.length,
    };
    bestResources[resourceType] = bestRecord(best, best.verification);
  }

  const inferenceItems = byResource.get('inference') || [];
  if (inferenceItems.length > 0) {
    const aggregatesByModel = {};
    const bestsByModel = {};
    for (const item of inferenceItems) {
      const model = item.model || item.signed_result.result.extra?.model || 'unknown';
      const currentAgg = aggregatesByModel[model] || {
        strategy: 'sum_of_verified_signed_results',
        metric: item.signed_result.result.metric,
        value: 0,
        unit: item.signed_result.result.unit,
        sample_count: 0,
        label: 'sum of verified signed node results for this model',
      };
      currentAgg.value += Number(item.signed_result.result.value) || 0;
      currentAgg.sample_count += 1;
      aggregatesByModel[model] = currentAgg;
      const curBest = bestsByModel[model];
      if (!curBest || item.signed_result.result.value > curBest.signed_result.result.value) {
        bestsByModel[model] = item;
      }
    }
    for (const agg of Object.values(aggregatesByModel)) {
      agg.value = +agg.value.toFixed(6);
    }
    networkResources.inference = {
      resource_type: 'inference',
      status: 'signed',
      aggregate_by_model: aggregatesByModel,
      sample_count: inferenceItems.length,
    };
    bestResources.inference = {
      resource_type: 'inference',
      status: 'signed',
      metric: 'inference.tokens_per_sec',
      models: Object.fromEntries(
        Object.entries(bestsByModel)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([model, item]) => [model, bestRecord(item, item.verification)])
      ),
    };
  }

  return {
    network: {
      generated_at: generatedAt,
      trust_model: 'aggregate = sum of verified signed node results; unsigned or invalid results are excluded',
      node_count: nodes.length,
      activity: {
        label: 'sum of self-reported signed node results and counters',
        inferences_served: sumField(nodes, 'inferences_served'),
        tokens_served: sumField(nodes, 'tokens_served'),
        receipts_verified: sumField(nodes, 'receipts_verified'),
        proofs_issued: sumField(nodes, 'proofs_issued'),
        disputes_resolved: sumField(nodes, 'disputes_resolved'),
        peers_online: sumField(nodes, 'peers_online'),
        uptime_seconds: sumField(nodes, 'uptime_seconds'),
      },
      resources: networkResources,
      rejected_results: rejected,
    },
    bests: {
      generated_at: generatedAt,
      trust_model: 'best = highest verified single signed result, traceable to the producing node DID',
      resources: bestResources,
      rejected_results: rejected,
    },
    // Exposed so buildCommunities can attribute each verified result to the
    // region that produced it, without verifying any signature twice.
    verified: dedupeVerified(verified),
    rejected,
  };
}

// ---------------------------------------------------------------------------
// I/O (skipped entirely under test — see aggregate-founders.test.mjs).
// ---------------------------------------------------------------------------

/**
 * The last published version of a derived-but-persisted file. Absent on the very
 * first run; after that it is the prior state of the ledger. A parse failure
 * returns null rather than throwing: a corrupt ledger must not stop the network
 * from publishing today's truth, and the merge treats null as "no history".
 */
function readPublished(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** Where every verified public room statement is kept. See buildGramxRooms. */
const GRAMX_ARCHIVE_PATH = 'data/gramx-archive.jsonl';

/** Where every signed turn statement is kept. See mergeTurnArchive. */
const TURN_ARCHIVE_PATH = 'data/turns-archive.jsonl';

/**
 * The turn archive, one signed statement per line.
 *
 * Best-effort per line, like readHistory and like the daemon's own ledger reader: a
 * single unparseable line is skipped rather than fatal. An archive that refused to
 * load because one byte was corrupt would take every agent off the site with it, and
 * the line is still in the file for anyone auditing.
 */
function readTurnArchive(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/**
 * Network-wide high-water marks. Same rule as a community's: replaced only by a
 * strictly greater verified value, and carrying the ts + DID of the machine that
 * proved it. Bounded by the number of resource types — seven — forever.
 *
 * rejected_results is NOT merged. It describes what happened in this run; an old
 * rejection is not a standing accusation against a node.
 */
export function mergeBests(previous, current) {
  if (!previous?.resources) return current;
  const merged = { ...current.resources };
  for (const [resourceType, held] of Object.entries(previous.resources)) {
    // Drop a type that is no longer a metered resource net, however well signed
    // its record is. The signature was always real; the CLASSIFICATION was wrong,
    // and a valid signature over a misfiled measurement does not entitle it to
    // stay on the page as capacity.
    if (!isResourceType(resourceType)) continue;
    if (held?.status !== 'signed' || typeof held.value !== 'number') continue;
    if (!keepHeldBest(resourceType, held)) continue;
    const now = merged[resourceType];
    const nowIsSigned = now?.status === 'signed' && typeof now.value === 'number';
    if (!nowIsSigned || betterBest(resourceType, now, held)) merged[resourceType] = held;
  }
  return { ...current, resources: merged };
}

/**
 * mergeModels — the model matrix, persisted the same way communities and bests are.
 *
 * buildModels() is a snapshot: a model only appears while a node that probed it is
 * VISIBLE this run (its proof snapshot in data/nodes/ or a reporter's mesh view). But
 * a signed probe HAPPENED — the node measured a real context length, on real hardware,
 * and signed it. When that node sleeps its probe should not un-happen, exactly as a best
 * or a region does not un-happen (see mergeCommunityLedger). Without this merge, a model
 * page 404s the moment its prober goes quiet, and /inference/models/[slug] can build
 * nothing — the intermittent empty matrix.
 *
 * The merge keeps signed evidence and carries its ts/DID, so a reader judges its age.
 * Keyed by model, and by node within a model, it grows with the NETWORK, not with time.
 * rejected_results is NOT merged: it describes THIS run, not a standing accusation.
 */
function pickGreaterProof(prev, cur, field) {
  const pv = prev && typeof prev[field] === 'number' ? prev[field] : null;
  const cv = cur && typeof cur[field] === 'number' ? cur[field] : null;
  if (pv === null) return cur || null;
  if (cv === null) return prev || null;
  return cv >= pv ? cur : prev; // tie → the fresher (current) proof
}

/**
 * Capability names that must be read PESSIMISTICALLY across nodes: if any node
 * saw it fail, the network-level flag says so.
 *
 * A capability is normally optimistic — some machine proved it, and the
 * per-machine table shows which. That is wrong for "the tool loop terminated",
 * because a model that hangs on one machine will hang on another, and an
 * optimistic reading would hide the one fact that predicts a specialist
 * silently never returning.
 */
const PESSIMISTIC_CAPS = new Set(['tools_loop_terminated', 'tools.loop_ends']);

/**
 * The six legacy boolean capability names, and what they are called on the way
 * out. `structured_out` is renamed because the site has always called it
 * `structured_output`; the rest pass through unchanged.
 */
const LEGACY_CAP_KEYS = {
  tools: 'tools',
  tools_loop_terminated: 'tools_loop_terminated',
  structured_out: 'structured_output',
  thinking: 'thinking',
  vision: 'vision',
  audio: 'audio',
  faithful_tool_result: 'faithful_tool_result',
};

/**
 * Pulls every measured capability out of a signed probe payload.
 *
 * ── WHY THIS IS NOT A WHITELIST ANY MORE ────────────────────────────────────
 *
 * It used to be two hardcoded lists of six names. Everything the probe learned
 * beyond those six was silently discarded on the way to the site — and the
 * daemon had been signing a seventh, `faithful_tool_result`, for weeks. That is
 * the capability that separates a model which calls a tool from one which
 * understands the answer, and it is the exact failure that sent a specialist to
 * report "I am unable to access real-time market data" about data it had just
 * been handed. The evidence was published, verified, and thrown away here.
 *
 * The daemon now signs a `capabilities` array — the capability REGISTRY, whose
 * whole point is that it grows (code, research, multi-hop tools, speech in both
 * directions, dozens of languages) without anything downstream needing a
 * release. A whitelist here would defeat that by construction, so this reads
 * whatever the payload carries.
 *
 * `asked` is the mask: an entry that was not asked is OMITTED rather than
 * recorded as false, because the site reads an absent capability as "nobody
 * measured this" and a present false as "measured, and it cannot". Collapsing
 * those two is how an engine that hiccuped once made a model permanently
 * incapable in the eyes of the network.
 */
function capsFromProbe(extra) {
  const out = [];
  if (!extra || typeof extra !== 'object') return out;

  // Registry form, when the node is new enough to publish it.
  if (Array.isArray(extra.capabilities)) {
    for (const c of extra.capabilities) {
      if (!c || typeof c.id !== 'string' || c.asked !== true) continue;
      // THE THIRD ELEMENT IS THE MEASUREMENT, and it is why non-text models
      // stopped being a checkbox. A verdict says a machine got audio out of
      // musicgen; the facts beside it say four seconds of it, at 32 kHz, in
      // 1.6 seconds of wall clock, on a 10-core machine with 16 GiB. One of
      // those is a page worth indexing.
      if (supersededSpeechScore(c)) continue;
      out.push([c.id, c.passed === true, c.facts && typeof c.facts === 'object' ? c.facts : null]);
    }
  }
  // Legacy booleans. Kept unconditionally, not as a fallback: a node that has
  // not re-probed since the registry landed publishes only these, and dropping
  // them would blank the page for every model measured before it. The site
  // collapses a legacy name against its registry replacement when both arrive.
  for (const [from, to] of Object.entries(LEGACY_CAP_KEYS)) {
    if (typeof extra[from] === 'boolean') out.push([to, extra[from], null]);
  }

  return out;
}

/**
 * A speech language result scored under the first scoring rule (no
 * `scoring_norm` in its facts) for any language but English. That rule deleted
 * combining marks, so every non-English score was computed on words with their
 * vowel signs and nukta removed (epn-daemon ScoringNormVersion, 22 Nov 2026).
 * It is OMITTED, which the site reads as "not measured", never as "cannot",
 * until a gram measures it again under the current rule. English was the one
 * language that rule scored as Latin, so its results stand.
 */
export function supersededSpeechScore(c) {
  const f = c && c.facts;
  return Boolean(
    typeof c?.id === 'string' && c.id.startsWith('lang.') && c.id !== 'lang.en' &&
    f && typeof f === 'object' && typeof f.error_rate === 'number' && !(f.scoring_norm >= 2),
  );
}

/**
 * The better of two measurements of one capability.
 *
 * ── WHY THIS IS NOT ONE COMPARISON ──────────────────────────────────────────
 *
 * "Best" is not a property of a measurement, it is a property of a modality.
 * For a render, more steps per second is better. For speech, a LOWER realtime
 * factor is better, because that field is wall clock over media seconds. For
 * everything else the honest fallback is wall clock: whoever finished first.
 *
 * A single `>` here would have picked the slowest speech engine in the fleet
 * and published it as the best, with a signature under it, and nothing would
 * have looked wrong.
 *
 * A PASSING measurement always beats a failing one, whatever the numbers. A
 * machine that abandoned a render measured itself honestly and its rate is
 * worth publishing in the per-node table — it is not the headline for a model
 * that another machine actually rendered.
 */
export function pickBetterMeasurement(prev, cur) {
  if (!prev) return cur;
  if (!cur) return prev;
  if (prev.passed !== cur.passed) return prev.passed ? prev : cur;

  const better = (field, lowerIsBetter) => {
    const a = Number(prev[field]) || 0;
    const b = Number(cur[field]) || 0;
    if (a > 0 && b > 0) return lowerIsBetter ? (b < a ? cur : prev) : b > a ? cur : prev;
    if (b > 0) return cur;
    if (a > 0) return prev;
    return null;
  };

  // Rendering: rate first, because it survives a render that was abandoned and
  // is comparable across step counts in a way wall clock is not.
  const bySteps = better('steps_per_second', false);
  if (bySteps) return bySteps;
  // Speech, music, video: lower realtime factor is faster. See ModalityFacts.
  const byRealtime = better('realtime_factor', true);
  if (byRealtime) return byRealtime;
  const byFrames = better('frames_per_second', false);
  if (byFrames) return byFrames;
  // Whoever finished first.
  const byClock = better('elapsed_ms', true);
  if (byClock) return byClock;

  return prev;
}

/**
 * A model's headline media measurements: the best signed one per capability,
 * across this run, the last published file, and every node it still lists.
 *
 * `...cur` took them from the CURRENT run alone, so Whisper small's headline
 * was whichever gram reported last -- a Kaggle CPU at 7x slower than real
 * time -- while a T4 in the same file had signed 2x faster (founder, 30 Nov:
 * "the fastest is not seen"). A node's own measurement carries the probe
 * signature that covers it, so the headline stays checkable.
 */
export function mergeMeasurements(prev, cur, nodes = []) {
  const out = { ...(prev || {}) };
  for (const [k, v] of Object.entries(cur || {})) out[k] = pickBetterMeasurement(out[k], v);
  for (const n of nodes) {
    for (const [k, v] of Object.entries(n.measurements || {})) {
      const passed = n.capabilities?.[k];
      if (!v || typeof v !== 'object' || typeof passed !== 'boolean') continue;
      if (out[k]?.node_did === n.node_did && out[k]?.ts) continue; // already the signed headline
      out[k] = pickBetterMeasurement(out[k], {
        ...v, passed, node_did: n.node_did, hardware: n.hardware || null,
        ts: n.probed_at || null, payload_sha256: n.probe_payload_sha256 || null, signature: n.probe_signature || null,
      });
    }
  }
  return Object.keys(out).length ? out : cur;
}

function mergeModelCaps(prev = {}, cur = {}) {
  const out = { ...prev };
  for (const [cap, val] of Object.entries(cur)) {
    if (typeof val !== 'boolean') continue;
    if (PESSIMISTIC_CAPS.has(cap)) {
      // Pessimistic: if ANY run saw the loop hang, the matrix says so.
      out[cap] = out[cap] === undefined ? val : out[cap] && val;
    } else {
      // Optimistic: some node proved it. `false` from both stays false.
      out[cap] = out[cap] === true || val === true;
    }
  }
  return out;
}

function mergeOneModel(prev, cur) {
  if (!prev) return cur;

  // A node's proof snapshot is atomic, so a node that reported THIS run replaces its
  // prior entry; a node absent this run keeps its last one, whose probed_at/measured_at
  // shows its age.
  const byNode = new Map((prev.nodes || []).map((n) => [n.node_did, n]));
  for (const n of cur.nodes || []) {
    // THE PEAK IS A HIGH-WATER MARK PER NODE; the latest is what it does now.
    // best_throughput used to be a high-water mark over the whole model while
    // the per-node table showed each node's latest -- so the headline said
    // 165 tok/s and the fastest row said 98, both signed by the same machine
    // on different days, and nothing on the page explained the gap.
    const p = byNode.get(n.node_did);
    if (p && Number(p.peak_tokens_per_sec) > Number(n.peak_tokens_per_sec || 0)) {
      n.peak_tokens_per_sec = p.peak_tokens_per_sec;
      n.peak_measured_at = p.peak_measured_at;
      n.peak_signature = p.peak_signature;
      n.peak_signing_payload_b64 = p.peak_signing_payload_b64;
    }
    // Cost facts a node signed once stay until it signs them again.
    for (const k of ['resident_mib', 'resident_vram_mib', 'weights_mib', 'cold_start_ms', 'obtained_bytes', 'obtained_ms']) {
      if (!(Number(n[k]) > 0) && p && Number(p[k]) > 0) n[k] = p[k];
    }
    for (const k of ['obtained_from', 'obtained_size_basis', 'resident_basis']) {
      if (!n[k] && p && p[k]) n[k] = p[k];
    }
    byNode.set(n.node_did, n);
  }
  const nodes = [...byNode.values()].sort((a, b) => (b.tokens_per_sec || 0) - (a.tokens_per_sec || 0));

  return {
    ...cur,
    provider_count: nodes.length,
    // Strictly greater PROVED value wins, carrying the DID + ts that proved it.
    effective_ctx: pickGreaterProof(prev.effective_ctx, cur.effective_ctx, 'value'),
    served_ctx: pickGreaterProof(prev.served_ctx, cur.served_ctx, 'value'),
    family: prev.family || cur.family || null,
    member: prev.member || cur.member || null,
    signed_family: cur.signed_family || prev.signed_family || null,
    signed_member: cur.signed_member || prev.signed_member || null,
    best_throughput: pickGreaterProof(prev.best_throughput, cur.best_throughput, 'tokens_per_sec'),
    declared: cur.declared || prev.declared || null,
    capabilities: mergeModelCaps(prev.capabilities, cur.capabilities),
    sample_count: nodes.filter((n) => typeof n.tokens_per_sec === 'number').length,
    // BATCH VARIANTS SURVIVE THEIR PROVER SLEEPING, like every other signed proof
    // in this file.
    //
    // Everything above is merged; variants were not, and `...cur` meant they came
    // from the CURRENT run alone. So a model's proved batch-serving shapes appeared
    // whenever the gram that swept them happened to be visible and silently vanished
    // when it was not — the page showing batch capacity on one refresh and none on
    // the next. That is the exact failure the surrounding merge exists to prevent:
    // a signed sweep does not un-happen because its prober went to sleep.
    variants: mergeVariants(prev.variants, cur.variants),
    measurements: mergeMeasurements(prev.measurements, cur.measurements, nodes),
    nodes,
  };
}

// mergeVariants unions two variant lists, keyed by the shape that was PROVED.
//
// A variant is one (node, slots, context) operating point, so that triple is its
// identity: the same gram re-sweeping the same shape replaces its earlier figure, and
// a different shape is a different proof that stands on its own. Ties go to the newer
// timestamp, because a re-sweep is a fresh measurement of the same thing rather than a
// competing claim — this is not a high-water mark, and quietly keeping the best number
// a machine ever produced would misreport what it can do now.
function mergeVariants(prevList, curList) {
  const byShape = new Map();
  const key = (v) => `${v.node_did}|${v.slots}|${v.context_tokens}`;

  for (const v of prevList || []) {
    if (v && v.node_did) byShape.set(key(v), v);
  }
  for (const v of curList || []) {
    if (!v || !v.node_did) continue;
    const existing = byShape.get(key(v));
    if (!existing || Number(v.ts || 0) >= Number(existing.ts || 0)) {
      byShape.set(key(v), v);
    }
  }

  return [...byShape.values()].sort(
    (a, b) => (b.aggregate_tokens_per_sec || 0) - (a.aggregate_tokens_per_sec || 0),
  );
}

export function mergeModels(previous, current) {
  if (!previous?.models?.length) return current;
  const prevBySlug = new Map(previous.models.map((m) => [m.slug, m]));

  const out = [];
  const seen = new Set();
  for (const cur of current.models) {
    seen.add(cur.slug);
    out.push(mergeOneModel(prevBySlug.get(cur.slug), cur));
  }
  // Models nobody probed this run keep their signed evidence and their page.
  for (const prev of previous.models) {
    if (seen.has(prev.slug)) continue;
    out.push(prev);
  }

  const merged = collapseSameSlug(out, previous.models);
  merged.sort((a, b) => b.provider_count - a.provider_count || a.name.localeCompare(b.name));
  // A run where no reporting node published its catalog must not erase the
  // catalog every model is filed by; the last one stands until a newer arrives.
  const families = current.families && current.families.length ? current.families : previous.families || current.families;
  return { ...current, families, model_count: merged.length, models: merged };
}

// ONE FILE, ONE RECORD. Two refs that differ only in case
// (hf.co/unsloth/gemma-4-E2B-it-GGUF:q4_k_m and ...:Q4_K_M) are the same file:
// the Hub matches a quant tag without regard to case, and both carry the same
// slug. They were published as two builds with the same nodes and numbers, so
// every row of that model's page appeared twice (founder, 16 Nov 2026). Records
// sharing a slug are merged into the one whose published build address has no
// digest suffix, so the address people already link to is the one that stays.
export function collapseSameSlug(models, previousModels = []) {
  const prevBuild = new Map((previousModels || []).map((m) => [m.name, m.build || '']));
  const bySlug = new Map();
  for (const m of models) {
    if (!bySlug.has(m.slug)) bySlug.set(m.slug, []);
    bySlug.get(m.slug).push(m);
  }
  const out = [];
  for (const group of bySlug.values()) {
    if (group.length === 1) {
      out.push(group[0]);
      continue;
    }
    const plain = (m) => !/-[0-9a-f]{8}$/.test(prevBuild.get(m.name) || '');
    const ordered = [...group].sort((a, b) => Number(plain(b)) - Number(plain(a)) || a.name.localeCompare(b.name));
    let keep = ordered[0];
    for (const other of ordered.slice(1)) keep = mergeOneModel(other, keep);
    // The merged records' old addresses, so the site can redirect them.
    const own = prevBuild.get(keep.name) || '';
    const aliases = new Set([...(keep.build_aliases || [])]);
    for (const m of ordered.slice(1)) {
      for (const b of [prevBuild.get(m.name), m.build, ...(m.build_aliases || [])]) if (b && b !== own) aliases.add(b);
    }
    if (aliases.size) keep = { ...keep, build_aliases: [...aliases].sort() };
    out.push(keep);
  }
  return out;
}

function readHistory(name) {
  const path = `${NODES_DIR}/${name}.history.jsonl`;
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function loadNodes() {
  const files = existsSync(NODES_DIR)
    ? readdirSync(NODES_DIR).filter((f) => f.endsWith('.json') && !f.endsWith('.mesh.json'))
    : [];
  const nodes = [];
  const nodeHistories = {};
  for (const f of files) {
    try {
      const n = JSON.parse(readFileSync(`${NODES_DIR}/${f}`, 'utf8'));
      const name = n.name || f.replace(/\.json$/, '');
      const history = readHistory(name);
      nodeHistories[name] = history;
      nodes.push({
        name,
        // class is self-reported by the node's own reporter script; only
        // 'founder' and 'community' are meaningful today (Task 3 widens
        // aggregation to both — previously only 'founder' was kept at all).
        class: n.class || 'community',
        domain: n.domain || null,
        online: n.online === true,
        peer_count: n.peer_count ?? null,
        peers_online: n.peers_online ?? n.peer_count ?? null,
        peers_distinct_total: n.peers_distinct_total ?? null,
        process_uptime_seconds: n.uptime_seconds ?? null, // raw, resets on restart — NOT the headline figure
        uptime_seconds: lifetimeUptimeSeconds(history), // headline figure: survives restarts
        availability_pct: availabilityPct(history),
        first_seen_at: firstSeenAt(history),
        heartbeats_recorded: history.length,
        epnd_version: n.epnd_version || null,
        inferences_served: n.inferences_served ?? 0,
        tokens_served: n.tokens_served ?? 0,
        receipts_verified: n.receipts_verified ?? 0,
        proofs_issued: n.proofs_issued ?? 0,
        disputes_resolved: n.disputes_resolved ?? 0,
        proof_snapshot: n.proof_snapshot || null,
        checked_at: n.checked_at || null,
      });
    } catch (e) {
      console.error('skip', f, e.message);
    }
  }
  return { nodes, nodeHistories };
}

// -- GRAMX ROOM TOTALS -------------------------------------------------------
//
// What a whole room did, summed from the epoch statements its grams each signed.
//
// Every rule the daemon's payment.Rollup enforces is enforced again HERE, because
// this side must not trust the reporter that collected the bytes any more than a
// browser trusts this aggregator:
//
//   verify        a statement whose signature does not check against the DID that
//                 published it is DISCARDED. A number containing unverifiable input
//                 is not a weaker proof, it is not a proof.
//   own work only a statement signed by one gram but claiming to be another's is
//                 refused, or one peer could inflate a room with grams that never ran.
//   provider only one piece of work between two grams in a room produces TWO signed
//                 statements (provider and consumer). Summing both inflates a room by
//                 exactly the volume of its own internal traffic, so the more a gramx
//                 talks to itself the busier it would look. Only the provider side --
//                 the gram that actually burned the seconds -- is counted; self is
//                 counted once.
//   coverage      omission is undetectable, so the total always ships with how many
//                 grams contributed. A bare number would imply a completeness it
//                 cannot have.
//
// The statements are carried and verified as PUBLISHED BYTES wherever possible. See
// the int64-nanosecond lesson in verifySignedResult: a payload rebuilt in JS is not
// automatically the payload that was signed.

const GRAMX_SIDE_PROVIDER = 'provider';
const GRAMX_SIDE_SELF = 'self';

/** Verifies one signed epoch statement against the DID that published it. */
export function verifyEpochStatement(statement, fromDID) {
  try {
    if (!statement || typeof statement !== 'object') {
      return { ok: false, reason: 'not an object' };
    }
    if (!statement.node_did || statement.node_did !== fromDID) {
      return { ok: false, reason: 'statement is about a different gram than the one that published it' };
    }
    const sig = signatureBuffer(statement.sig);
    if (sig.length === 0) return { ok: false, reason: 'missing signature' };

    // VERIFY THE BYTES THAT WERE SIGNED. NEVER REBUILD THEM.
    //
    // This used to reconstruct the payload by re-marshalling the fields in Go's
    // struct order, and it was wrong in a way that looked right: Go and JavaScript
    // do not render every float64 to the same string, so genuine statements were
    // refused by an ed25519 check working perfectly. Measured on live published
    // data, 17 of 19 statements failed — silently, leaving room totals that looked
    // complete and were a small arbitrary subset.
    //
    // It is the int64-nanosecond bug again, on a new record type, and the remedy is
    // the one already proven here: the daemon publishes what it signed and this
    // reads it. A statement without carried bytes is UNVERIFIABLE, which is our gap
    // to close by shipping the daemon fix everywhere — never a reason to guess.
    if (!statement.signing_payload_b64) {
      return { ok: false, reason: 'no signed bytes published with this statement' };
    }
    const payload = Buffer.from(statement.signing_payload_b64, 'base64');
    const key = publicKeyFromDID(fromDID);
    if (!verifySignature(null, payload, key, sig)) {
      return { ok: false, reason: 'signature does not verify' };
    }

    // The carried bytes are what the signature covers, so the readable fields must
    // agree with them — otherwise a valid payload could be published beside a
    // re-labelled envelope and the numbers read from the wrong one. Same guard
    // payloadMatchesResult applies to signed results.
    let decoded;
    try {
      decoded = JSON.parse(payload.toString('utf8'));
    } catch {
      return { ok: false, reason: 'carried payload is not readable JSON' };
    }
    for (const k of ['node_did', 'gramx_id', 'resource_type', 'epoch_start', 'side']) {
      if (decoded[k] !== undefined && decoded[k] !== statement[k]) {
        return { ok: false, reason: `envelope disagrees with the signed payload on ${k}` };
      }
    }
    for (const k of ['total_units', 'total_cost_uusd', 'credit_uusd']) {
      if (decoded[k] !== undefined && Number(decoded[k]) !== Number(statement[k])) {
        return { ok: false, reason: `envelope disagrees with the signed payload on ${k}` };
      }
    }

    return { ok: true, payload_b64: statement.signing_payload_b64 };
  } catch (err) {
    return { ok: false, reason: (err && err.message) || 'verify failed' };
  }
}

/** Rolls verified statements into per-room, per-resource totals with coverage. */
export function buildGramxRooms(nodes, generatedAt, meshViews = [], archived = []) {
  const collected = [];
  const addFrom = (source) => {
    const epochs = source && source.gramx_epochs;
    if (!epochs || typeof epochs !== 'object') return;
    for (const [room, raw] of Object.entries(epochs)) {
      const list = Array.isArray(raw) ? raw : [];
      for (const st of list) {
        collected.push({ room, fromDID: st && st.node_did, statement: st });
      }
    }
  };
  for (const n of nodes || []) addFrom(n);
  for (const view of meshViews || []) {
    for (const n of (view && view.nodes) || []) addFrom(n);
  }
  // THE ARCHIVE AFTER WHAT ARRIVED TODAY. A reporter carries only the hours it
  // still holds, so a room used to leave the page when its gram slept, and
  // room_count swung between 0 and 14 from one run to the next (15 Nov 2026).
  // Every statement that verified is kept (data/gramx-archive.jsonl) and re-
  // verified here each run, so the totals are a function of every signed hour,
  // not of whichever hours one reporter still had. Today's copies come first,
  // so a room's `signed` sample is its freshest evidence.
  for (const a of archived || []) {
    if (a && a.room && a.statement) collected.push({ room: a.room, fromDID: a.statement.node_did, statement: a.statement });
  }

  // ONE ORDER, WHATEVER ORDER THE REPORTS ARRIVED IN: newest hour first, then a
  // fixed key. The rollup keeps the first copy of a statement and the first 24 as
  // a room's `signed` sample, so arrival order used to decide both, and the
  // archive and gramx.json were rewritten whenever a reporter's window shifted.
  const orderKey = (c) => [
    c.room, c.fromDID || '', (c.statement && c.statement.resource_type) || '', (c.statement && c.statement.side) || '',
    (c.statement && c.statement.late === true ? 'late|' + (c.statement.generated_at || '') : ''),
    // A copy carrying its signed bytes sorts ahead of one that does not.
    c.statement && c.statement.signing_payload_b64 ? '0' : '1',
  ].join('|');
  collected.sort((a, b) =>
    (Number(b.statement && b.statement.epoch_start) || 0) - (Number(a.statement && a.statement.epoch_start) || 0) ||
    orderKey(a).localeCompare(orderKey(b)));

  const rooms = new Map();
  const seen = new Set();
  const kept = [];
  let rejected = 0;

  let withheld = 0;

  for (const { room, fromDID, statement } of collected) {
    if (!room || !fromDID) { rejected++; continue; }

    // A PRIVATE ROOM IS NEVER NAMED IN A PUBLIC ARTIFACT.
    //
    // The daemon already strips these at the door (see api.publicStatementsOnly),
    // and this is the second lock on the same door. The rule is not "trust the
    // reporter": this file re-verifies every signature rather than trusting the
    // collector, and it must re-enforce every privacy rule for exactly the same
    // reason. A reporter running an older build, or a hand-edited node file, would
    // otherwise put a private circle's id, its members' DIDs and its hour-by-hour
    // activity into a public repository.
    //
    // Withheld, not rejected. A private statement is not a bad statement — it is a
    // good one that is none of the public's business — and counting it as a
    // verification failure would make an honest network look like it was publishing
    // forgeries.
    if (statement && statement.private === true) { withheld++; continue; }

    const v = verifyEpochStatement(statement, fromDID);
    if (!v.ok) { rejected++; continue; }

    // A LATE statement (gram build 2026-10-19) is a second, additive record for an
    // hour already settled: it carries only the receipts the first one did not.
    // Keyed apart from the original, and from any other late pass, so neither is
    // dropped as a duplicate of the other.
    const dedupe = fromDID + '|' + room + '|' + statement.resource_type + '|' + statement.epoch_start +
      (statement.late === true ? '|late|' + statement.generated_at + '|' + statement.receipt_count : '');
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    kept.push({ room, statement });

    let entry = rooms.get(room);
    if (!entry) {
      entry = { gramx_id: room, resources: new Map(), contributors: new Set(), rejected: 0 };
      rooms.set(room, entry);
    }
    entry.contributors.add(fromDID);

    const side = statement.side;
    if (side !== GRAMX_SIDE_PROVIDER && side !== GRAMX_SIDE_SELF) {
      if (side !== 'consumer') entry.rejected++;
      continue;
    }

    const rt = statement.resource_type || 'unknown';
    let acc = entry.resources.get(rt);
    if (!acc) {
      acc = {
        resource_type: rt, total_units: 0, total_cost_uusd: 0, credit_uusd: 0,
        receipt_count: 0, statements: 0, epochs: new Set(),
        first_epoch: null, last_epoch: null, signed: [],
      };
      entry.resources.set(rt, acc);
    }
    acc.total_units += Number(statement.total_units) || 0;
    acc.total_cost_uusd += Number(statement.total_cost_uusd) || 0;
    acc.credit_uusd += Number(statement.credit_uusd) || 0;
    acc.receipt_count += Number(statement.receipt_count) || 0;
    acc.statements++;
    acc.epochs.add(statement.epoch_start);
    if (acc.first_epoch === null || statement.epoch_start < acc.first_epoch) acc.first_epoch = statement.epoch_start;
    if (acc.last_epoch === null || statement.epoch_end > acc.last_epoch) acc.last_epoch = statement.epoch_end;

    // Carry the verified bytes so a BROWSER can check the same statement itself.
    // Capped: the page needs enough to show the number is real, not the archive.
    if (acc.signed.length < 24) {
      acc.signed.push({
        node_did: fromDID,
        epoch_start: statement.epoch_start,
        total_units: statement.total_units,
        total_cost_uusd: statement.total_cost_uusd,
        credit_uusd: statement.credit_uusd,
        side: statement.side,
        signature: statement.sig,
        signing_payload_b64: v.payload_b64,
      });
    }
  }

  const out = [];
  for (const entry of rooms.values()) {
    const resources = [];
    for (const acc of entry.resources.values()) {
      resources.push({
        resource_type: acc.resource_type,
        total_units: Math.round(acc.total_units * 1e6) / 1e6,
        total_cost_uusd: acc.total_cost_uusd,
        credit_uusd: acc.credit_uusd,
        receipt_count: acc.receipt_count,
        statements: acc.statements,
        epochs: acc.epochs.size,
        first_epoch: acc.first_epoch,
        last_epoch: acc.last_epoch,
        signed: acc.signed,
      });
    }
    resources.sort((a, b) => a.resource_type.localeCompare(b.resource_type));
    if (resources.length === 0) continue;
    out.push({
      gramx_id: entry.gramx_id,
      contributors: [...entry.contributors].sort(),
      contributor_count: entry.contributors.size,
      rejected: entry.rejected,
      resources,
    });
  }
  out.sort((a, b) => a.gramx_id.localeCompare(b.gramx_id));

  const result = {
    generated_at: generatedAt,
    room_count: out.length,
    rejected,
    // How many signed statements were withheld for being about a private room.
    // Reported as a COUNT and nothing else: a reader can see that this page is not
    // the whole network without learning anything about the rooms it is not.
    withheld_private: withheld,
    // Said in the data, not in a footnote a reader can drop: these totals are what
    // the listed grams REPORTED. A gram that never published leaves no signature to
    // notice the absence of, so this can never be read as a room's complete
    // activity -- only as its verified, attributed floor.
    coverage_note: 'totals are summed from verified provider-side statements by the listed contributors; grams that did not publish are invisible, so these are a verified floor, not a complete account',
    rooms: out,
  };
  // What to keep for the next run; not part of the published file.
  Object.defineProperty(result, 'archive', { value: kept, enumerable: false });
  return result;
}

// WHAT THE AGENTS DID, from the digest each gram signed about its own.
//
// The same three rules the room rollup enforces, for the same reasons:
//
//   verify        a digest whose signature does not check against the DID that
//                 published it is DISCARDED, not down-weighted.
//   own work only a digest signed by one gram but claiming to be another's is refused.
//   coverage      the totals ship with how many grams contributed, because omission
//                 is undetectable and a bare number would imply completeness.
//
// There is no provider/consumer split here and there must not be one. A turn is
// taken ONCE, by one agent, on one gram — it is not a two-sided exchange the way a
// metered resource is, so there is nothing to double-count and nothing to pick a side
// of. Deduping is by (gram, agent, room, epoch), which is exactly the key the daemon
// grouped by.
//
// The resource figures here are an ATTRIBUTION of cost that data/gramx.json already
// accounts for, seen from the agent's side rather than the room's. They must never be
// added to it — that would bill the network twice for one second of compute.

/** Verifies one signed agent-turn digest against the DID that published it. */
export function verifyTurnStatement(statement, fromDID) {
  try {
    if (!statement || typeof statement !== 'object') {
      return { ok: false, reason: 'not an object' };
    }
    if (!statement.node_did || statement.node_did !== fromDID) {
      return { ok: false, reason: 'digest is about a different gram than the one that published it' };
    }
    const sig = signatureBuffer(statement.sig);
    if (sig.length === 0) return { ok: false, reason: 'missing signature' };

    // Carried bytes only. This record type has float64 fields (vcpu_seconds,
    // energy_kwh), which is precisely the shape that made re-marshalling in JS refuse
    // 17 of 19 genuine epoch statements. Rebuilding the payload here would repeat that
    // bug knowingly.
    if (!statement.signing_payload_b64) {
      return { ok: false, reason: 'no signed bytes published with this digest' };
    }
    const payload = Buffer.from(statement.signing_payload_b64, 'base64');
    const key = publicKeyFromDID(fromDID);
    if (!verifySignature(null, payload, key, sig)) {
      return { ok: false, reason: 'signature does not verify' };
    }

    let decoded;
    try {
      decoded = JSON.parse(payload.toString('utf8'));
    } catch {
      return { ok: false, reason: 'carried payload is not readable JSON' };
    }
    // The envelope must agree with the bytes the signature covers, or a valid payload
    // could be published beside a re-labelled envelope and the numbers read from the
    // wrong one.
    for (const k of ['node_did', 'persona_id', 'gramx_id', 'epoch_start']) {
      if (decoded[k] !== undefined && decoded[k] !== statement[k]) {
        return { ok: false, reason: 'envelope disagrees with the signed payload on ' + k };
      }
    }
    for (const k of ['turns', 'tool_calls', 'held', 'failed', 'gated']) {
      if (decoded[k] !== undefined && Number(decoded[k]) !== Number(statement[k])) {
        return { ok: false, reason: 'envelope disagrees with the signed payload on ' + k };
      }
    }

    return { ok: true, payload_b64: statement.signing_payload_b64 };
  } catch (err) {
    return { ok: false, reason: (err && err.message) || 'verify failed' };
  }
}

/**
 * Every turn statement the daemons published this run, verified once and kept whole.
 *
 * Exposed for the same reason buildProofOutputs exposes `verified`: the turn archive
 * is extended from exactly these, and no signature is verified twice to do it.
 */
export function collectVerifiedTurnStatements(nodes, meshViews = []) {
  const collected = [];
  const addFrom = (source) => {
    const raw = source && source.agent_turns;
    if (!Array.isArray(raw)) return;
    for (const st of raw) {
      collected.push({ fromDID: st && st.node_did, statement: st });
    }
  };
  for (const n of nodes || []) addFrom(n);
  for (const view of meshViews || []) {
    for (const n of (view && view.nodes) || []) addFrom(n);
  }

  const statements = [];
  let rejected = 0;

  for (const { fromDID, statement } of collected) {
    if (!fromDID) { rejected++; continue; }

    // The daemon strips a private room's id BEFORE signing the digest, so a private
    // statement arrives here already anonymous and its work can be published safely
    // — that is the whole design. This guard is for a statement that is marked
    // private and STILL carries a room id, which can only mean an older or altered
    // signer. The work is dropped rather than the id trusted to be harmless.
    if (statement && statement.private === true && statement.gramx_id) { rejected++; continue; }

    const v = verifyTurnStatement(statement, fromDID);
    if (!v.ok) { rejected++; continue; }

    // Whole, and carrying the bytes that were signed — what the archive keeps and what
    // a browser re-checks. Carried through untouched, never rebuilt.
    statements.push({ ...statement, signing_payload_b64: v.payload_b64 });
  }

  return { statements, rejected };
}

/** Rolls verified turn digests into per-agent totals, with the rooms they worked in. */
export function buildAgentTurns(nodes, generatedAt, meshViews = []) {
  const { statements, rejected } = collectVerifiedTurnStatements(nodes, meshViews);
  return rollAgentTurns(statements, generatedAt, rejected);
}

/**
 * The roll itself, over statements that are already verified.
 *
 * Split out from collection so the SAME roll runs over one run's statements and over
 * the whole archive. That is what keeps the published totals a function of the record
 * they claim to summarise — the discipline turn_digest.go's Digest already keeps on
 * the daemon side, held one level further along the road.
 */
/**
 * Order a count map by size, then by name, and bound it.
 *
 * Bounded because a tool name is whatever a harness calls it -- MCP servers
 * synthesize them at runtime -- so this is one of the few maps in the payload
 * whose key space nothing on this side controls. Ordered by count so the bound
 * cuts the tail rather than an alphabetical slice, and by name within a tie so
 * two runs over an unchanged ledger stay byte-identical.
 */
function rankedCounts(counts, max = 64) {
  return Object.fromEntries(
    Object.entries(counts)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, max),
  );
}

export function rollAgentTurns(statements, generatedAt, rejected = 0) {
  const agents = new Map();
  const seen = new Set();
  const grams = new Set();
  // PRACTICE IS COUNTED APART. A statement whose every turn was asked by a
  // simulated person (`simulated`, turn_digest.go) never adds to an agent's
  // real work or the network totals; it is rolled by the room it was asked in
  // -- `industry:<slug>` -- so each industry shows its own held rate.
  const practice = new Map();

  for (const statement of statements || []) {
    const fromDID = statement.node_did;
    const persona = statement.persona_id || 'unnamed';
    const room = statement.gramx_id || '';
    const simulated = statement.simulated === true;
    const dedupe = [fromDID, persona, room, statement.epoch_start, simulated ? 'sim' : ''].join('|');
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    grams.add(fromDID);
    if (simulated) {
      const key = room || 'industry:unnamed';
      let pr = practice.get(key);
      if (!pr) {
        pr = { gramx_id: key, turns: 0, held: 0, failed: 0, corrected: 0, output_tokens: 0,
          grams: new Set(), first_epoch: null, last_epoch: null };
        practice.set(key, pr);
      }
      for (const k of ['turns', 'held', 'failed', 'corrected', 'output_tokens']) {
        pr[k] += Number(statement[k]) || 0;
      }
      pr.grams.add(fromDID);
      if (pr.first_epoch === null || statement.epoch_start < pr.first_epoch) pr.first_epoch = statement.epoch_start;
      if (pr.last_epoch === null || statement.epoch_end > pr.last_epoch) pr.last_epoch = statement.epoch_end;
      continue;
    }

    // Keyed by (gram, agent). NOT by agent name alone: two grams may each run a
    // concierge called "evo", and merging them would invent one agent out of two and
    // attribute each gram's work to the other. An agent belongs to the gram that
    // vouches for it — that is what its DID is for.
    const key = fromDID + '|' + persona;
    let a = agents.get(key);
    if (!a) {
      a = {
        node_did: fromDID, persona_id: persona, kind: statement.kind || '',
        turns: 0, tool_calls: 0, held: 0, failed: 0, gated: 0, corrected: 0,
        prompt_tokens: 0, output_tokens: 0,
        // CACHE READS ARE THE INPUT, not a footnote on it. Measured on
        // 9e3c79: 1,226,610,340 cache-read tokens against 66,510 of true
        // input -- the page published the 66,510 and dropped the rest, so
        // the largest agent in the network read as having consumed almost
        // nothing. turn_digest.go split these fields precisely so a reader
        // could tell them apart at their ~10x price difference; summing
        // only prompt_tokens threw that away one layer further along.
        cache_read_tokens: 0, cache_write_tokens: 0,
        // Money that LEFT the network, at the provider's published rate.
        // Never folded into the resource figures: those are credited back
        // at settlement and a vendor's invoice is not.
        external_cost_uusd: 0,
        vcpu_seconds: 0, gpu_seconds: 0, energy_kwh: 0, carbon_grams: 0,
        rooms: new Set(), models: new Set(), tools: new Set(),
        // HOW MUCH, not only WHICH. `models` and `tools` are name SETS -- they
        // say an agent touched a model, never that it did any work there. The
        // counts lived only inside the signed payloads, which the page decoded
        // from `signed` -- and `signed` is capped at 24 below. On the live
        // ledger that meant the model mix was drawn from 956 of 19,038 turns:
        // opus 952, haiku 4, and sonnet missing altogether despite sitting
        // right there in the name list. Summed here instead, over every
        // statement, so the breakdown is not a sample of the newest few hours.
        model_turns: {}, tool_counts: {},
        // The turns actually described by that breakdown. Statements signed
        // before the counts existed contribute turns and no attribution, so a
        // mix rendered without this denominator silently claims to describe
        // work it has never seen.
        detailed_turns: 0,
        first_epoch: null, last_epoch: null, epochs: new Set(), signed: [],
      };
      agents.set(key, a);
    }
    for (const k of ['turns', 'tool_calls', 'held', 'failed', 'gated', 'corrected',
      'prompt_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
      'external_cost_uusd',
      'vcpu_seconds', 'gpu_seconds', 'energy_kwh', 'carbon_grams']) {
      a[k] += Number(statement[k]) || 0;
    }
    if (room) a.rooms.add(room);
    for (const m of statement.models || []) a.models.add(m);
    for (const t of statement.tools || []) a.tools.add(t);
    let described = false;
    for (const [k, v] of Object.entries(statement.model_turns || {})) {
      a.model_turns[k] = (a.model_turns[k] || 0) + (Number(v) || 0);
      described = true;
    }
    for (const [k, v] of Object.entries(statement.tool_counts || {})) {
      a.tool_counts[k] = (a.tool_counts[k] || 0) + (Number(v) || 0);
      described = true;
    }
    if (described) a.detailed_turns += Number(statement.turns) || 0;
    a.epochs.add(statement.epoch_start);
    if (a.first_epoch === null || statement.epoch_start < a.first_epoch) a.first_epoch = statement.epoch_start;
    if (a.last_epoch === null || statement.epoch_end > a.last_epoch) a.last_epoch = statement.epoch_end;

    // Carry the verified bytes so a BROWSER can check the same digest itself.
    // Capped: the page needs enough to show the number is real, not the archive —
    // and since the roll runs newest-first over data/turns-archive.jsonl, these are
    // the freshest statements. Nothing is lost by the cap: the archive keeps every
    // statement, and the totals above are summed from all of them, not from these.
    if (a.signed.length < 24) {
      a.signed.push({
        node_did: fromDID,
        epoch_start: statement.epoch_start,
        turns: statement.turns,
        held: statement.held,
        signature: statement.sig,
        signing_payload_b64: statement.signing_payload_b64,
      });
    }
  }

  const out = [];
  for (const a of agents.values()) {
    // Held rate is over the turns that HAVE an outcome, never over all turns. A
    // receipt written before the outcome field existed has none, and dividing by every
    // turn would report a settled agent as failing.
    const decided = a.held + a.failed + a.gated;
    // A turn signed held and later overturned (a re-ask, a checker's miss) is
    // counted in `held` AND in `corrected`; it did not hold.
    const stood = Math.max(0, a.held - a.corrected);
    out.push({
      node_did: a.node_did,
      persona_id: a.persona_id,
      kind: a.kind,
      turns: a.turns,
      tool_calls: a.tool_calls,
      held: a.held, failed: a.failed, gated: a.gated, corrected: a.corrected,
      decided,
      held_pct: decided > 0 ? +((stood / decided) * 100).toFixed(1) : null,
      prompt_tokens: a.prompt_tokens,
      output_tokens: a.output_tokens,
      cache_read_tokens: a.cache_read_tokens,
      cache_write_tokens: a.cache_write_tokens,
      external_cost_uusd: a.external_cost_uusd,
      vcpu_seconds: Math.round(a.vcpu_seconds * 1e6) / 1e6,
      gpu_seconds: Math.round(a.gpu_seconds * 1e6) / 1e6,
      energy_kwh: a.energy_kwh,
      carbon_grams: Math.round(a.carbon_grams * 1e3) / 1e3,
      rooms: [...a.rooms].sort(),
      models: [...a.models].sort(),
      tools: [...a.tools].sort(),
      // Ordered by count, then by name so a tie cannot reorder between runs --
      // the beacon republishes on any byte change and churn that did not happen
      // is churn every reader downstream pays for.
      model_turns: rankedCounts(a.model_turns),
      tool_counts: rankedCounts(a.tool_counts),
      detailed_turns: a.detailed_turns,
      epochs: a.epochs.size,
      first_epoch: a.first_epoch,
      last_epoch: a.last_epoch,
      signed: a.signed,
    });
  }
  out.sort((x, y) => y.turns - x.turns || x.persona_id.localeCompare(y.persona_id));

  const totals = out.reduce((t, a) => {
    t.turns += a.turns; t.tool_calls += a.tool_calls;
    t.held += a.held; t.failed += a.failed; t.gated += a.gated; t.corrected += a.corrected;
    t.prompt_tokens += a.prompt_tokens; t.output_tokens += a.output_tokens;
    t.cache_read_tokens += a.cache_read_tokens;
    t.cache_write_tokens += a.cache_write_tokens;
    t.external_cost_uusd += a.external_cost_uusd;
    return t;
  }, {
    turns: 0, tool_calls: 0, held: 0, failed: 0, gated: 0, corrected: 0,
    prompt_tokens: 0, output_tokens: 0,
    cache_read_tokens: 0, cache_write_tokens: 0, external_cost_uusd: 0,
  });
  const decided = totals.held + totals.failed + totals.gated;

  return {
    generated_at: generatedAt,
    agent_count: out.length,
    gram_count: grams.size,
    rejected,
    totals: {
      ...totals,
      decided,
      held_pct: decided > 0 ? +((Math.max(0, totals.held - totals.corrected) / decided) * 100).toFixed(1) : null,
    },
    practice: [...practice.values()].map((pr) => {
      const decidedP = pr.held + pr.failed;
      return {
        gramx_id: pr.gramx_id, turns: pr.turns, held: pr.held, failed: pr.failed,
        corrected: pr.corrected,
        held_pct: decidedP > 0 ? +((Math.max(0, pr.held - pr.corrected) / decidedP) * 100).toFixed(1) : null,
        output_tokens: pr.output_tokens, grams: pr.grams.size,
        first_epoch: pr.first_epoch, last_epoch: pr.last_epoch,
      };
    }).sort((x, y) => y.turns - x.turns || x.gramx_id.localeCompare(y.gramx_id)),
    // Said in the data, not in a footnote a reader can drop.
    coverage_note: 'turn counts are summed from every digest the listed grams have signed about their own agents, including epochs their daemons have since aged out of the seven-day window they publish; a gram that has never published is invisible, so these are a verified floor, not a complete account. The resource figures attribute cost already accounted in data/gramx.json and must not be added to it.',
    agents: out,
  };
}

/**
 * THE TURN ARCHIVE — every statement a daemon ever signed about its agents, kept
 * because the daemon itself cannot keep them.
 *
 * turn_digest.go folds a TRAILING SEVEN DAYS and says why: "a DHT value is size-capped
 * and a ledger is not, and an unbounded digest would grow until the put silently
 * failed". That bound is right for a DHT put and wrong for a ledger. A turn that fell
 * out of the window still happened. Without this archive the site published whatever
 * the window happened to hold, so an agent's total SHRANK as its work aged, and when
 * every gram was briefly quiet the whole file went to zero agents — which is not a
 * quiet network, it is a network that forgot. data/turns.json blinked between two
 * agents and none of them roughly every quarter hour, and each site build that landed
 * on an empty one died: `output: export` refuses a dynamic route with no params and
 * reports it as a missing generateStaticParams(), which is not where the fault is.
 *
 * Merge, never regenerate — the rule bests, communities and the model matrix already
 * follow (see mergeModels, mergeCommunityLedger).
 *
 * ON ADDING, WHICH IS THE PART THAT MUST NOT BE GOT WRONG. The unit here is the signed
 * per-epoch statement, and the key is (gram, agent, room, epoch) — the same key the
 * roll dedupes on. That key is what makes adding safe: a daemon republishes the same
 * epoch on every run for a week, and each one lands exactly once, so totals can be
 * summed from the archive without billing the network many times over for one turn. A
 * gram that was offline and later backfills an old epoch has it counted, because the
 * epoch is keyed by when the work happened and not by when it was heard.
 *
 * Ordering is by epoch, oldest first: the archive is appended to far more often than
 * it is rewritten, and a stable order keeps each run's diff to the lines it actually
 * added.
 */
export function mergeTurnArchive(previous, incoming) {
  const byKey = new Map();
  const keyOf = (s) => [s.node_did, s.persona_id || 'unnamed', s.gramx_id || '', s.epoch_start].join('|');

  for (const s of previous || []) {
    if (s && s.node_did) byKey.set(keyOf(s), s);
  }
  for (const s of incoming || []) {
    if (!s || !s.node_did) continue;
    const held = byKey.get(keyOf(s));
    // The same gram's statement about the same agent in the same hour is the same
    // statement; it does not improve by being heard again. The one exception is a copy
    // that carries its signed bytes where the held one does not — the number is
    // identical, but only one of them can be checked in a reader's browser, and more
    // checkable at the same value is always the record to keep. Same rule as a best.
    if (!held || (!held.signing_payload_b64 && s.signing_payload_b64)) byKey.set(keyOf(s), s);
  }

  return [...byKey.values()].sort(
    (a, b) =>
      (Number(a.epoch_start) || 0) - (Number(b.epoch_start) || 0) ||
      String(a.node_did).localeCompare(String(b.node_did)) ||
      String(a.persona_id || '').localeCompare(String(b.persona_id || '')) ||
      String(a.gramx_id || '').localeCompare(String(b.gramx_id || ''))
  );
}

// PRIVATE WORK COUNTS, WITHOUT SAYING WHERE.
//
// Withholding private rooms entirely was an over-correction. It made a gram that
// works mostly inside private circles look idle, and a gram's weight is supposed to
// be what it earned. The distinction that was missing is between the WORK and its
// CONTEXT:
//
//   the work     how many GPU-seconds, at what cost, credited back by how much.
//                Aggregate, resource-typed, unremarkable on its own.
//   the context  which room, which members, which hour was busy. This is what a
//                competitor mines. Never published.
//
// Each gram signs ONE statement per (resource, hour) summed across EVERY private room
// it served — see payment.PrivateAggregateStatement, which explains why summing
// BEFORE signing is the part that matters: four id-less statements for one hour say
// this gram serves four private rooms, and published hourly their individual rhythms
// come back by size.
//
// Verified here like everything else, and NOT cross-checkable the way a public room's
// total is: there are no per-room statements to check it against, by design. It is a
// signed assertion by a known identity. Members of a room check their own room.

/** Verifies one signed private-work aggregate against the DID that published it. */
export function verifyPrivateAggregate(statement, fromDID) {
  try {
    if (!statement || typeof statement !== 'object') {
      return { ok: false, reason: 'not an object' };
    }
    if (!statement.node_did || statement.node_did !== fromDID) {
      return { ok: false, reason: 'aggregate is about a different gram than the one that published it' };
    }
    // A room id here means the aggregate was built by something that did not
    // understand what it is for. Refused rather than stripped: we do not know what
    // else that signer got wrong.
    if (statement.gramx_id) {
      return { ok: false, reason: 'a private aggregate must not name a room' };
    }
    const sig = signatureBuffer(statement.sig);
    if (sig.length === 0) return { ok: false, reason: 'missing signature' };
    if (!statement.signing_payload_b64) {
      return { ok: false, reason: 'no signed bytes published with this aggregate' };
    }
    const payload = Buffer.from(statement.signing_payload_b64, 'base64');
    const key = publicKeyFromDID(fromDID);
    if (!verifySignature(null, payload, key, sig)) {
      return { ok: false, reason: 'signature does not verify' };
    }
    let decoded;
    try {
      decoded = JSON.parse(payload.toString('utf8'));
    } catch {
      return { ok: false, reason: 'carried payload is not readable JSON' };
    }
    if (decoded.gramx_id) {
      return { ok: false, reason: 'the signed payload names a room' };
    }
    for (const k of ['node_did', 'resource_type', 'epoch_start', 'side']) {
      if (decoded[k] !== undefined && decoded[k] !== statement[k]) {
        return { ok: false, reason: 'envelope disagrees with the signed payload on ' + k };
      }
    }
    for (const k of ['total_units', 'total_cost_uusd', 'credit_uusd']) {
      if (decoded[k] !== undefined && Number(decoded[k]) !== Number(statement[k])) {
        return { ok: false, reason: 'envelope disagrees with the signed payload on ' + k };
      }
    }

    return { ok: true, payload_b64: statement.signing_payload_b64 };
  } catch (err) {
    return { ok: false, reason: (err && err.message) || 'verify failed' };
  }
}

/** Network-wide private work, by resource. No rooms, no members, no per-gram split. */
export function buildPrivateWork(nodes, generatedAt, meshViews = []) {
  const collected = [];
  const addFrom = (source) => {
    const raw = source && source.private_work;
    if (!Array.isArray(raw)) return;
    for (const st of raw) collected.push({ fromDID: st && st.node_did, statement: st });
  };
  for (const n of nodes || []) addFrom(n);
  for (const view of meshViews || []) {
    for (const n of (view && view.nodes) || []) addFrom(n);
  }

  const byResource = new Map();
  const grams = new Set();
  const seen = new Set();
  let rejected = 0;

  for (const { fromDID, statement } of collected) {
    if (!fromDID) { rejected++; continue; }
    const v = verifyPrivateAggregate(statement, fromDID);
    if (!v.ok) { rejected++; continue; }

    // Provider side only, exactly as the room rollup does: one piece of work between
    // two grams produces two statements, and summing both would inflate the network
    // by the volume of its own internal traffic.
    const side = statement.side;
    if (side !== 'provider' && side !== 'self') continue;

    const dedupe = [fromDID, statement.resource_type, statement.epoch_start, side].join('|');
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    grams.add(fromDID);

    const rt = statement.resource_type || 'unknown';
    let acc = byResource.get(rt);
    if (!acc) {
      acc = { resource_type: rt, total_units: 0, total_cost_uusd: 0, credit_uusd: 0, receipt_count: 0, epochs: new Set() };
      byResource.set(rt, acc);
    }
    acc.total_units += Number(statement.total_units) || 0;
    acc.total_cost_uusd += Number(statement.total_cost_uusd) || 0;
    acc.credit_uusd += Number(statement.credit_uusd) || 0;
    acc.receipt_count += Number(statement.receipt_count) || 0;
    acc.epochs.add(statement.epoch_start);
  }

  // NOT per gram. A per-gram breakdown of private work, published alongside a public
  // list of which grams belong to which region, narrows a private room to a handful
  // of machines. The count of contributing grams is published; the split between them
  // is not.
  const resources = [...byResource.values()]
    .map((a) => ({
      resource_type: a.resource_type,
      total_units: Math.round(a.total_units * 1e6) / 1e6,
      total_cost_uusd: a.total_cost_uusd,
      credit_uusd: a.credit_uusd,
      receipt_count: a.receipt_count,
      epochs: a.epochs.size,
    }))
    .sort((a, b) => a.resource_type.localeCompare(b.resource_type));

  return {
    generated_at: generatedAt,
    gram_count: grams.size,
    rejected,
    note: 'work done inside private rooms, summed across every room and every gram. No room is named, no membership is implied, and there is no per-gram split — the work is public, its context is not. Signed by each gram that did it; not cross-checkable by strangers, because the per-room statements it sums are deliberately unpublished.',
    resources,
  };
}

export function buildAggregate(nodes, nodeHistories) {
  const founders = nodes.filter((n) => n.class === 'founder');
  const community = nodes.filter((n) => n.class !== 'founder');
  // Founders first, then everyone else — grouping, not filtering (Task 3).
  const ordered = [...founders, ...community].sort((a, b) => {
    const classRank = (n) => (n.class === 'founder' ? 0 : 1);
    if (classRank(a) !== classRank(b)) return classRank(a) - classRank(b);
    return (b.domain ? 1 : 0) - (a.domain ? 1 : 0);
  });

  const tokens = sumField(nodes, 'tokens_served');

  return {
    generated_at: new Date().toISOString(),
    // Every totals/peers/network figure below is a SUM OF SELF-REPORTED
    // per-node counters. No independent/settlement-verified total exists yet
    // (see docs/NETWORK_METERING_TRUST_MODEL.md for the trusted-total design
    // gap this leaves open).
    node_count: nodes.length,
    founder_count: founders.length,
    community_count: community.length,
    full_founder_count: founders.filter((n) => n.domain).length,
    online_count: nodes.filter((n) => n.online).length,
    cloud_rate_usd_per_1m: CLOUD_RATE_USD_PER_1M,
    totals: {
      label: 'sum of self-reported node counters (all reporting nodes, not one box)',
      inferences_served: sumField(nodes, 'inferences_served'),
      tokens_served: tokens,
      displaced_cloud_usd: +((tokens / 1e6) * CLOUD_RATE_USD_PER_1M).toFixed(2),
      receipts_verified: sumField(nodes, 'receipts_verified'),
      proofs_issued: sumField(nodes, 'proofs_issued'),
      disputes_resolved: sumField(nodes, 'disputes_resolved'),
      // Lifetime uptime summed across the fleet, in node-years. Derived from
      // heartbeat history (see lifetimeUptimeSeconds), not raw process uptime.
      node_years_uptime: +(sumField(nodes, 'uptime_seconds') / 31557600).toFixed(3),
    },
    peers: {
      label: 'local self-reported peer-store counts, summed per node (not a deduplicated network total — two nodes connected to each other each count that edge once)',
      online_now: sumField(nodes, 'peers_online'),
      connected_ever: sumField(nodes, 'peers_distinct_total'),
      trend: mergePeerTrend(nodeHistories),
    },
    nodes: ordered,
  };
}

/**
 * Derives the regional/community view purely from each node's signed
 * proof_snapshot.region (community_id = IN_<pincode>, from the daemon's location
 * bench). No hardcoded region list: a community appears here the moment a node
 * reports it, and disappears when no node does.
 *
 * It reads reporters AND every peer seen on the DHT (mesh views). Reporters are
 * the handful of machines running the status reporter; peers are everyone else.
 * Reading only reporters made the map a map of our own boxes: a verified node in
 * Hyderabad was signing its placement into bootstrap-01's mesh view and never
 * appeared in a region, because it does not run our reporter. A community is a
 * fact about the network, not about who we happen to poll.
 *
 * Each community also carries the best VERIFIED signed result per resource
 * produced by a node in it — traceable to the producing DID, with the signature
 * and payload hash — plus the results that failed verification there. Evidence
 * belongs where it was produced. `verified` is the deduped set from
 * buildProofOutputs; pass it so a result is verified exactly once.
 */
/**
 * buildModels — the model matrix, from signatures rather than model cards.
 *
 * Two independent signed sources per model, answering different questions:
 *
 *   proof_snapshot.model_probes[model]   what the model CAN do on that hardware.
 *     Its payload carries effective_ctx — the context length the node PROVED by
 *     needle-in-haystack recall, not the one the card advertises — and one flag
 *     per capability, each measured by actually running it.
 *
 *   resources.inference.models[model]    how FAST it ran there, in tokens/s.
 *
 * Every signature is verified here, against the DID that produced it, before any
 * number leaves this function. A probe that fails verification is reported in
 * rejected_results and contributes nothing: it does not get to be a model card
 * with a signature-shaped hole in it.
 *
 * declared_ctx is deliberately NOT published. The DHT model ad carries a
 * bench_digest with no signature beside it, so a declared context taken from it
 * would be an unverifiable number sitting next to verified ones — exactly the
 * confusion this file exists to prevent. What a model claims about itself is its
 * author's assertion. We publish what a machine proved.
 */
/** A URL-safe slug for one model. `qwen3:0.6b` -> `qwen3-0.6b`. */
export function modelSlug(name) {
  return name.replace(/[:/]/g, '-').replace(/[^a-zA-Z0-9._-]/g, '').toLowerCase();
}

function nodeEntry(m, nodeDid) {
  if (!m.nodes.has(nodeDid)) {
    m.nodes.set(nodeDid, { node_did: nodeDid, capabilities: {} });
  }
  return m.nodes.get(nodeDid);
}

export function buildModels(nodes, generatedAt = new Date().toISOString(), meshViews = []) {
  // The declared catalog, collected from every reporting node. Kept apart from
  // `models` below because they answer different questions: one is what the
  // world publishes, the other is what machines here measured.
  const catalogFamilies = collectCatalog([...(nodes || []), ...(meshViews || []).flatMap((v) => v?.nodes || [])]);
  const entries = [
    ...nodes.map((n) => ({ name: n.name, proof_snapshot: proofSnapshotOf(n) })),
    ...meshViews
      .flatMap((v) => (Array.isArray(v?.nodes) ? v.nodes : []))
      .map((n) => ({ name: n.name || null, proof_snapshot: n.proof_snapshot })),
  ];

  const byModel = new Map();
  const rejected = [];

  const upsert = (model, nodeDid) => {
    if (!byModel.has(model)) {
      byModel.set(model, {
        name: model,
        providers: new Set(),
        capabilities: {},
        effective_ctx: null,
        // Beside effective_ctx, never merged into it. See where it is set.
        served_ctx: null,
        // Catalog placement: /inferences/<family>/<member>. Null means no family
        // claims this ref, which is the common case and a real answer — the model
        // keeps its own page rather than being filed under a guess.
        family: null,
        member: null,
        throughput: [],
        // Every VERIFIED batch-variant measurement across every node — one
        // per (node, slots, context) operating point. A model can carry
        // several; unlike effective_ctx/best_throughput this is never
        // reduced to a single "best" number, because the machine AND the
        // shape (slots x context) are both what a reader is choosing between.
        variants: [],
        // One entry per node that measured this model. A model matrix that averages
        // across machines hides the only thing a reader is choosing between.
        nodes: new Map(),
        declared: null,
      });
    }
    const m = byModel.get(model);
    if (nodeDid) m.providers.add(nodeDid);
    return m;
  };

  for (const { name, proof_snapshot: snap } of entries) {
    if (!snap) continue;

    const payloads = snap.model_probe_signing_payloads || {};
    for (const [model, signed] of Object.entries(snap.model_probes || {})) {
      const v = verifySignedResult(signed, payloads[model] || '');
      if (!v.ok) {
        rejected.push({
          node_name: name || null,
          node_did: signed?.result?.node_did || null,
          model,
          kind: 'probe',
          reason: v.reason,
        });
        continue;
      }
      const extra = signed.result.extra || {};
      const m = upsert(model, signed.result.node_did);

      // What the runtime DECLARED, as attested by a node's signature. Not the same
      // kind of fact as a measurement, and kept in its own field so it can never be
      // mistaken for one.
      if (!m.declared && (extra.declared_ctx || extra.declared_quantization)) {
        m.declared = {
          ctx: Number(extra.declared_ctx) || null,
          quantization: extra.declared_quantization ?? null,
          parameter_size: extra.declared_parameter_size ?? null,
          parameter_count: Number(extra.declared_parameter_count) || null,
          family: extra.declared_family ?? null,
          format: extra.declared_format ?? null,
          capabilities: extra.declared_capabilities ?? null,
          source: extra.declared_source ?? null,
          attested_by: signed.result.node_did,
        };
      }

      const node = nodeEntry(m, signed.result.node_did);
      node.effective_ctx = Number(extra.effective_ctx) || 0;
      node.runtime = extra.runtime ?? null;
      // HOW the runtime was delivered: "host" (a process on the machine) or
      // "pod" (the gram's cluster). Signed since gram build 2026-10-19; two
      // figures for one engine compare only within one delivery.
      node.runtime_backend = extra.runtime_backend ?? null;
      node.runtime_version = extra.runtime_version ?? null;
      node.probe_version = extra.probe_version ?? null;
      node.probe_ctx_ladder = extra.probe_ctx_ladder ?? null;
      // WHY THE CONTEXT WALK STOPPED (gram build 2026-10-19). Carried so a
      // reader can tell "the model lost the needle" from "this machine could
      // not serve the size" -- before it, both printed as a smaller number.
      node.ctx_stop = extra.ctx_stop ?? null;
      node.ctx_trained = Number(extra.ctx_trained) || null;
      node.ctx_affordable = Number(extra.ctx_affordable) || null;
      node.probed_at = signed.result.ts;
      node.probe_payload_sha256 = v.payload_sha256;
      // A digest alone is not checkable — it is a claim about bytes the reader
      // does not have. The signature and the signed bytes travel with it so the
      // per-machine table on a model page can be verified machine by machine,
      // which is the whole point of listing machines separately.
      node.probe_signature = signed.signature;
      node.probe_signing_payload_b64 = v.payload_b64 || undefined;
      for (const [key, val, facts] of capsFromProbe(extra)) {
        node.capabilities[key] = val;
        if (facts) {
          node.measurements = node.measurements || {};
          node.measurements[key] = facts;
        }
      }
      // THE MACHINE, WITHOUT WHICH A RATE IS UNREADABLE. Two nodes reporting 41s
      // and 318s for one render are not in conflict — they are two hardware
      // classes, and a table that omits the class makes them look like a
      // contradiction. A class and never an identity: see ProbeHardware.
      if (extra.hardware && typeof extra.hardware === 'object') {
        node.hardware = extra.hardware;
      }
      // WHAT IT COSTS TO HOLD, signed beside what it does: resident bytes (and
      // the share on the card), weights on disk, and the cold start this
      // machine paid. Published per node because they are facts about the
      // model AS THIS MACHINE LOADED IT.
      for (const k of ['resident_mib', 'resident_vram_mib', 'weights_mib', 'cold_start_ms']) {
        if (Number(extra[k]) > 0) node[k] = Number(extra[k]);
      }
      // HOW THE WEIGHTS ARRIVED (gram build 2026-10-25): from upstream, from a
      // gram's copy, or already here; the bytes and the time it took. Signed by
      // the host beside the probe, so the cost of fetching a model is a fact on
      // its page and not only a line on one gram's meter.
      for (const k of ['obtained_bytes', 'obtained_ms']) {
        if (Number(extra[k]) > 0) node[k] = Number(extra[k]);
      }
      for (const k of ['obtained_from', 'obtained_size_basis', 'resident_basis']) {
        if (typeof extra[k] === 'string' && extra[k]) node[k] = extra[k];
      }

      // FAMILY, FROM THE SIGNED PAYLOAD. Attested rather than inferred here: the
      // node's catalog placed the ref, and re-deriving it from the name at this
      // end would split one model across two families the moment two engines
      // called the same weights different things.
      if (typeof extra.family === 'string' && extra.family) {
        m.family = m.family || extra.family;
        if (typeof extra.member === 'string' && extra.member) m.member = m.member || extra.member;
        // What the gram SIGNED, kept apart from where today's catalog files the
        // model (tools/model-filing.mjs): the re-filing is ours, the receipt is
        // theirs.
        m.signed_family = m.signed_family || extra.family;
        if (typeof extra.member === 'string' && extra.member) m.signed_member = m.signed_member || extra.member;
      }

      const ctx = Number(extra.effective_ctx) || 0;
      if (ctx > 0 && (!m.effective_ctx || ctx > m.effective_ctx.value)) {
        m.effective_ctx = {
          value: ctx,
          node_did: signed.result.node_did,
          ts: signed.result.ts,
          payload_sha256: v.payload_sha256,
          signature: signed.signature,
          signing_payload_b64: v.payload_b64 || undefined,
          probe_version: extra.probe_version ?? null,
          stop: extra.ctx_stop ?? null,
          trained: Number(extra.ctx_trained) || null,
          affordable: Number(extra.ctx_affordable) || null,
          ladder: extra.probe_ctx_ladder ?? null,
        };
      }

      for (const [key, val, facts] of capsFromProbe(extra)) {
        if (facts) {
          m.measurements = m.measurements || {};
          m.measurements[key] = pickBetterMeasurement(m.measurements[key], {
            ...facts,
            passed: val,
            node_did: signed.result.node_did,
            hardware: extra.hardware && typeof extra.hardware === 'object' ? extra.hardware : null,
            ts: signed.result.ts,
            payload_sha256: v.payload_sha256,
            signature: signed.signature,
          });
        }
        // `false` is a measurement too: the node ran the probe and the model
        // could not do it. Only a capability nobody probed is absent.
        //
        // The network-level flag is the OPTIMISTIC one — some node proved it — and
        // the per-node table below is where a reader sees which. That is safe for a
        // capability and dangerous for a loop that does not terminate, so those
        // are pessimistic: if any node saw the loop hang, the matrix says so.
        if (PESSIMISTIC_CAPS.has(key)) {
          m.capabilities[key] = m.capabilities[key] === undefined ? val : m.capabilities[key] && val;
        } else if (val || m.capabilities[key] === undefined) {
          m.capabilities[key] = val;
        }
      }
    }

    const inference = snap.resources?.inference;
    const infPayloads = inference?.model_signing_payloads || {};
    for (const [model, signed] of Object.entries(inference?.models || {})) {
      const v = verifySignedResult(signed, infPayloads[model] || '');
      if (!v.ok) {
        rejected.push({
          node_name: name || null,
          node_did: signed?.result?.node_did || null,
          model,
          kind: 'throughput',
          reason: v.reason,
        });
        continue;
      }
      const m = upsert(model, signed.result.node_did);
      const extra = signed.result.extra || {};
      m.throughput.push({
        tokens_per_sec: signed.result.value,
        node_did: signed.result.node_did,
        ts: signed.result.ts,
        payload_sha256: v.payload_sha256,
        signature: signed.signature,
        signing_payload_b64: v.payload_b64 || undefined,
      });
      const node = nodeEntry(m, signed.result.node_did);
      node.tokens_per_sec = signed.result.value;
      // The node's peak is merged across runs (mergeOneModel); this run's
      // figure seeds it so a first-time node has one.
      node.peak_tokens_per_sec = signed.result.value;
      node.peak_measured_at = signed.result.ts;
      node.peak_signature = signed.signature;
      node.peak_signing_payload_b64 = v.payload_b64 || undefined;
      node.sample_count = Number(extra.sample_count) || null;
      node.total_tokens = Number(extra.total_tokens) || null;
      node.total_seconds = Number(extra.total_seconds) || null;
      node.measured_at = signed.result.ts;
      node.throughput_payload_sha256 = v.payload_sha256;
      node.throughput_signature = signed.signature;
      node.throughput_signing_payload_b64 = v.payload_b64 || undefined;
    }

    // Energy per model on the fixed test (epnd agent/model_energy.go): a fact
    // about a model on an engine on a machine, so it lives on the model's node
    // row beside its tokens/sec, with its tier and conditions.
    const energy = snap.resources?.energy;
    const energyPayloads = energy?.model_signing_payloads || {};
    for (const [model, signed] of Object.entries(energy?.models || {})) {
      const v = verifySignedResult(signed, energyPayloads[model] || '');
      if (!v.ok) {
        rejected.push({
          node_name: name || null,
          node_did: signed?.result?.node_did || null,
          model,
          kind: 'energy',
          reason: v.reason,
        });
        continue;
      }
      const extra = signed.result.extra || {};
      const m = upsert(model, signed.result.node_did);
      const node = nodeEntry(m, signed.result.node_did);
      node.joules_per_token = signed.result.value;
      node.energy_tier = extra.tier ?? null;
      node.energy_workload = extra.workload ?? null;
      node.energy_backend = extra.backend ?? null;
      node.energy_boundary = extra.boundary ?? null;
      node.joules_per_request = Number(extra.joules_per_request) || null;
      node.batch_joules_per_token = Number(extra.batch_joules_per_token) || null;
      node.energy_measured_at = signed.result.ts;
      node.energy_signature = signed.signature;
      node.energy_signing_payload_b64 = v.payload_b64 || undefined;
    }

    // Batch variants — proved serving capacity at a specific (slots, context)
    // operating point (internal/agent.SignBatchVariant / BatchVariantCache on
    // the daemon). Verified with the SAME verifySignedResult every other
    // signed figure on this page goes through — a batch variant is not a
    // second, weaker class of "signed". One model can carry many (one per
    // node x operating point), so — unlike effective_ctx/best_throughput —
    // nothing here is reduced to a single winner.
    const variantPayloads = inference?.variant_signing_payloads || {};
    for (const [model, signedList] of Object.entries(inference?.variants || {})) {
      const payloadsForModel = variantPayloads[model] || [];
      (Array.isArray(signedList) ? signedList : []).forEach((signed, i) => {
        const v = verifySignedResult(signed, payloadsForModel[i] || '');
        if (!v.ok) {
          rejected.push({
            node_name: name || null,
            node_did: signed?.result?.node_did || null,
            model,
            kind: 'batch_variant',
            reason: v.reason,
          });
          return;
        }
        const extra = signed.result.extra || {};
        const m = upsert(model, signed.result.node_did);
        const variant = {
          slots: Number(extra.slots) || 0,
          context_tokens: Number(extra.context_tokens) || 0,
          aggregate_tokens_per_sec: signed.result.value,
          per_request_tokens_per_sec: Number(extra.per_request_tokens_per_sec) || 0,
          kv_quant: extra.kv_quant ?? null,
          per_user_kv_mib: Number(extra.per_user_kv_mib) || null,
          resident_mib: Number(extra.resident_mib) || null,
          category: extra.category ?? null,
          node_did: signed.result.node_did,
          ts: signed.result.ts,
          payload_sha256: v.payload_sha256,
          signature: signed.signature,
          signing_payload_b64: v.payload_b64 || undefined,
        };
        m.variants.push(variant);
        const node = nodeEntry(m, signed.result.node_did);
        node.variants = node.variants || [];
        node.variants.push(variant);

        // ── SERVED CONTEXT, from the variant that proved it ─────────────────
        //
        // Beside effective_ctx and NEVER merged into it. Recall says the model
        // still found tokens planted throughout a prompt that long; served says
        // only that a machine allocated a cache that size and answered. A model
        // can do the second and not the first — this gram proved gemma4:e2b at
        // 32768 single-stream while its recall held to a fraction of that — and
        // publishing the larger number under the smaller one's name is exactly
        // the misreading this separation exists to prevent.
        //
        // SINGLE-STREAM ONLY. A context that fit with four slots sharing it also
        // fits with one, but the reverse is not true, and the question a reader
        // is asking is how much context ONE of them can have.
        //
        // It comes from the variant rather than the probe payload because the
        // sweep runs after the capability probe: at signing time the probe could
        // not yet know what the engine would go on to serve.
        if (variant.slots === 1 && variant.context_tokens > 0) {
          if (!m.served_ctx || variant.context_tokens > m.served_ctx.value) {
            m.served_ctx = {
              value: variant.context_tokens,
              node_did: signed.result.node_did,
              ts: signed.result.ts,
              payload_sha256: v.payload_sha256,
              signature: signed.signature,
              signing_payload_b64: v.payload_b64 || undefined,
              probe_version: null,
              recall_verified: extra.recall_verified === true,
            };
          }
        }
      });
    }
  }

  const models = [...byModel.values()]
    .map((m) => ({
      name: m.name,
      slug: modelSlug(m.name),
      provider_count: m.providers.size,
      effective_ctx: m.effective_ctx,
      served_ctx: m.served_ctx,
      family: m.family,
      member: m.member,
      signed_family: m.signed_family || null,
      signed_member: m.signed_member || null,
      declared: m.declared,
      capabilities: m.capabilities,
      // The best measurement per capability, each carrying the machine that
      // took it and the signature under it. Null for the text capabilities,
      // whose numbers have had their own fields since this file was written.
      measurements: m.measurements || null,
      best_throughput: m.throughput.reduce((top, t) => (!top || t.tokens_per_sec > top.tokens_per_sec ? t : top), null),
      sample_count: m.throughput.length,
      // Sorted by capacity (highest aggregate tok/s first), same rule as
      // best_throughput above — but never reduced to one row, since a reader
      // is choosing between machines AND between shapes (slots x context).
      variants: [...m.variants].sort((a, b) => b.aggregate_tokens_per_sec - a.aggregate_tokens_per_sec),
      nodes: [...m.nodes.values()].sort((a, b) => (b.tokens_per_sec || 0) - (a.tokens_per_sec || 0)),
    }))
    // A model nobody probed, timed, or ran a batch variant on is a name. It does
    // not appear.
    //
    // "Probed" means a signature proved SOMETHING, which is not the same as
    // "has a context length". This used to enumerate only text-shaped evidence —
    // effective_ctx, throughput, batch variants — so a model whose signed probe
    // proved a CAPABILITY and nothing else was discarded as a name. Two real
    // things fell through that hole: a speech model, which has no token context to
    // recall a needle from and no tokens/sec to report but does prove `audio`, and
    // any LLM whose capability probe passed while its context ladder failed.
    //
    // capabilities is only ever populated from a probe that VERIFIED, so a
    // non-empty map is itself signed evidence — that is why it belongs in this
    // filter and why adding it cannot let an unproven name through.
    .filter(
      (m) =>
        m.effective_ctx ||
        m.best_throughput ||
        m.variants.length > 0 ||
        Object.keys(m.capabilities).length > 0
    )
    .sort((a, b) => b.provider_count - a.provider_count || a.name.localeCompare(b.name));

  // ── FILE WHAT THE CATALOG ALREADY CLAIMS ────────────────────────────────
  //
  // A model's family normally rides in the signed probe payload, placed by the
  // node that ran it. Two things leave it empty anyway: a probe taken before
  // its family entered the catalog, and a measurement that arrives through the
  // inference-throughput path rather than the capability probe. Either way the
  // model lands at /inferences/model/<slug> and appears on no family page —
  // 17 of 36 published models were in that state.
  //
  // This is a JOIN ON AN IDENTIFIER, not a guess. It matches the model's name
  // against the artifact REFS the catalog itself publishes, which is the same
  // exact-string rule the node applies (builtin.FamilyOfIn); it never infers a
  // family from a name's shape. A model whose ref no family claims stays
  // unclaimed, which is the honest state for something pulled outside the
  // catalog — a bare engine tag, or a remote seat that is not a downloadable
  // artifact at all.
  //
  // The signed placement always wins: this only fills a blank.
  const catalogPlacement = new Map();
  for (const fam of catalogFamilies || []) {
    for (const mem of fam.members || []) {
      for (const art of mem.artifacts || []) {
        const ref = String(art.ref || '').trim().toLowerCase();
        if (ref && !catalogPlacement.has(ref)) catalogPlacement.set(ref, { family: fam.id, member: mem.id });
      }
    }
  }
  // Aliases second, so an obtainable ARTIFACT always answers before an engine's
  // own tag for the same weights. An alias is an identity claim the catalog
  // makes ("this tag is that member") and carries no size or attribution — it
  // exists because a gram that ran `ollama pull llama3.2:1b` has no artifact ref
  // to be filed under, and without it that measurement appears on no family page.
  for (const fam of catalogFamilies || []) {
    for (const mem of fam.members || []) {
      for (const alias of mem.aliases || []) {
        const key = String(alias || '').trim().toLowerCase();
        if (key && !catalogPlacement.has(key)) catalogPlacement.set(key, { family: fam.id, member: mem.id });
      }
    }
  }
  let placedFromCatalog = 0;
  for (const m of models) {
    if (m.family) continue;
    const hit = catalogPlacement.get(String(m.name || '').trim().toLowerCase());
    if (!hit) continue;
    m.family = hit.family;
    m.member = m.member || hit.member;
    m.family_source = 'catalog_ref';
    placedFromCatalog += 1;
  }
  if (placedFromCatalog > 0) {
    console.log(`[models] filed ${placedFromCatalog} model(s) under a family by exact catalog ref`);
  }

  // ── WHAT NOTHING CLAIMED, SAID OUT LOUD ───────────────────────────────────
  //
  // An unplaced model is not an error — a gram can pull anything, and a ref no
  // family claims is the honest state for it. But it was previously INVISIBLE:
  // the model simply appeared on no family page, and nobody could tell the
  // difference between "correctly unclaimed" and "the catalog lost its alias".
  //
  // It made exactly that mistake for weeks. The daemon's family merge dropped
  // seeded aliases whenever the hub also resolved a member, so llama3.2:1b and
  // three gemma-4 tags published under no family while the catalog held the
  // right answer the whole time. The failure was silent on both sides: the
  // daemon logged nothing, and this file emitted `family: null` without comment.
  //
  // Publishing the list is what makes the difference checkable. A name in here
  // that IS in the catalog is a bug; one that is not is a discovery job.
  const unplaced = models.filter((m) => !m.family).map((m) => m.name);
  if (unplaced.length > 0) {
    console.log(`[models] ${unplaced.length} model(s) no family claims: ${unplaced.join(', ')}`);
  }

  return {
    generated_at: generatedAt,
    // Models no family claims, by name — see the note above placement.
    unplaced_models: unplaced,
    // Says what a reader can check, not what we promise. Until this file carried
    // `signature` and `signing_payload_b64` the sentence below was true of the
    // PIPELINE and unverifiable from the ARTIFACT — a digest with nothing beside
    // it is a claim about bytes the reader does not have. Both are published now,
    // and the ed25519 public key is inside node_did, so "verify it yourself" is a
    // statement about this file rather than about our process.
    trust_model:
      'every field verified against the signature of the node that produced it, and re-verifiable by you: each signed figure carries the exact bytes the node signed (signing_payload_b64) and the signature over them, and the ed25519 public key is embedded in node_did. effective_ctx is the context length a node PROVED by recall, never the length a model card advertises',
    model_count: models.length,
    models,
    // ── THE CATALOG ─────────────────────────────────────────────────────────
    //
    // DECLARED, NOT MEASURED, and it carries no signature for exactly that
    // reason: every other field here is a claim about what a machine observed,
    // while this is a claim about what the world publishes.
    //
    // It is published because an index cannot be built only from what has been
    // measured. A family nobody has probed yet still needs a page — one saying
    // plainly that nothing has been measured — or the site can only show the
    // handful of models that happen to have been run, and the first gram to
    // probe a new family has nowhere to put the result.
    families: catalogFamilies,
    rejected_results: rejected,
  };
}

/**
 * Collects the model catalog every reporting node published.
 *
 * Merged by family id, then by member, then by artifact ref, so two nodes that
 * have resolved different parts of the same family produce one complete entry
 * rather than two partial ones. First writer wins on labels: they are all
 * saying the same thing, and a tie-break that preferred the newest would make
 * the file churn for no reason.
 */
export function collectCatalog(nodes) {
  const byFamily = new Map();
  for (const n of nodes || []) {
    for (const f of n?.proof_snapshot?.families || []) {
      if (!f?.id) continue;
      // THE NEWEST FILING OF A FAMILY WINS. A gram publishes which discovery
      // logic filed its members (schema_version; absent = older build). Grams on
      // different builds name the same weights differently -- e2b~bartowski on an
      // old one, e2b on a new one -- and a union of both kept retired member ids
      // alive for as long as any old gram reported. Equal versions still merge.
      const version = Number(f.schema_version) || 0;
      const held = byFamily.get(f.id);
      if (held && version < held.schema_version) continue;
      const fam = held && version === held.schema_version ? held : {
        id: f.id, display_name: f.display_name || f.id, vendor: f.vendor || null,
        purpose: f.purpose || [], members: new Map(), schema_version: version,
      };
      if (!fam.vendor && f.vendor) fam.vendor = f.vendor;
      if ((!fam.purpose || fam.purpose.length === 0) && f.purpose) fam.purpose = f.purpose;
      for (const m of f.members || []) {
        if (!m?.id) continue;
        const mem = fam.members.get(m.id) || {
          id: m.id, display_name: m.display_name || m.id, params: m.params || null,
          artifacts: new Map(), aliases: new Set(),
          // A derivative is filed beside the vendor member it came from (base);
          // the site lists it in its own section, never in the base's numbers.
          derivative: m.derivative === true, base: m.base || null,
          // Who CHANGED the weights of a derivative (not who packaged it).
          author: m.author || null,
        };
        if (!mem.aliases) mem.aliases = new Set();
        for (const a of m.artifacts || []) {
          if (!a?.ref || mem.artifacts.has(a.ref)) continue;
          mem.artifacts.set(a.ref, a);
        }
        // Other names for the same weights, unioned across reporting nodes. An
        // identity claim and never a cost claim — no size, no attribution.
        for (const alias of m.aliases || []) {
          if (typeof alias === 'string' && alias.trim()) mem.aliases.add(alias.trim());
        }
        fam.members.set(m.id, mem);
      }
      byFamily.set(f.id, fam);
    }
  }

  return [...byFamily.values()]
    .map((f) => ({
      id: f.id,
      display_name: f.display_name,
      vendor: f.vendor,
      purpose: f.purpose,
      schema_version: f.schema_version || undefined,
      members: [...f.members.values()]
        .map((m) => ({
          id: m.id,
          display_name: m.display_name,
          params: m.params,
          derivative: m.derivative || undefined,
          base: m.base || undefined,
          author: m.author || undefined,
          artifacts: [...m.artifacts.values()].sort((a, b) => (a.disk_mib || 0) - (b.disk_mib || 0)),
          aliases: m.aliases && m.aliases.size ? [...m.aliases].sort() : undefined,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * mergeCommunityLedger — the one file in this system that is NOT derivable from
 * scratch, and the reason that is worth it.
 *
 * Everything else here is a snapshot: run the aggregator, get the current truth.
 * That is wrong for two things.
 *
 * A region. `data/nodes/<name>.mesh.json` is regenerated wholesale from the
 * reporter's live DHT view every cycle, and most nodes appear ONLY there. So the
 * moment bootstrap-01 stops seeing a peer — a reboot, a network blip — that
 * peer's community vanished from communities.json, its page 404'd, and the
 * region blinked out of existence on the strength of one machine's connectivity.
 * A region that a node once signed itself into HAPPENED. It can go quiet. It
 * cannot un-happen.
 *
 * A best. `bestRecord` picked the highest value among results VISIBLE THIS RUN.
 * When the Hyderabad node slept, the network's best CPU silently fell from 1659
 * hashes/s to 330 and we published that as the best the network had ever proved.
 * It was measured. It was signed. We threw it away because a machine went to
 * sleep. That is the opposite of what this company sells.
 *
 * So: merge, never regenerate. A community and its high-water marks persist,
 * carrying first_seen_at / last_seen_at so a reader can judge the age of the
 * evidence for themselves.
 *
 * On size, which is the reason this is a merge and not an append: the ledger is
 * keyed by community, by node within a community, and by resource within a
 * community. It grows with the NETWORK, not with TIME. Ten thousand nodes is a
 * big file; ten years of ten nodes is the same file it is today. Nothing here
 * accumulates per-run. history.jsonl remains the append-only record; this is not
 * that.
 *
 * A high-water mark is replaced only by a strictly greater VERIFIED value. It
 * always carries the ts it was measured at and the DID that signed it, so an
 * old record from a departed machine reads as exactly what it is.
 */
export function mergeCommunityLedger(previous, current, directory = { entries: {} }) {
  const prevById = new Map((previous?.communities || []).map((c) => [c.id, c]));
  const now = current.generated_at;
  const out = [];
  const seenIds = new Set();

  for (const cur of current.communities) {
    seenIds.add(cur.id);
    const prev = prevById.get(cur.id);
    out.push(mergeOne(prev, cur, now));
  }

  // Communities nobody could see this run. They keep their evidence and their
  // page; they simply stop claiming anyone is online.
  for (const prev of prevById.values()) {
    if (seenIds.has(prev.id)) continue;
    out.push({
      ...prev,
      // Stamped here too, from this record's OWN label, so a region that happens to
      // be invisible on the run that introduced url_slug still gets its address —
      // and gets the label it has now, rather than whichever one the estimator
      // happens to be holding on the distant run when it next becomes visible.
      url_slug: prev.url_slug || communitySlug(prev),
      node_count: prev.nodes?.length || 0,
      online_count: 0,
      reporter_count: 0,
      nodes: (prev.nodes || []).map((n) => ({ ...n, online: false, visible: false })),
      bests: scrubHeldBests(prev.bests),
      rejected_results: prev.rejected_results || [],
    });
  }

  settleLedger(out, directory);
  out.sort((a, b) => b.node_count - a.node_count || a.id.localeCompare(b.id));
  return { ...current, community_count: out.length, communities: out };
}

/** A region is a pincode: COUNTRY_PINCODE, and nothing else is one. */
export function isRegionId(id) {
  return typeof id === 'string' && /^[A-Z]{2}_[0-9A-Z]{3,10}$/.test(id);
}

/**
 * ONE GRAM, ONE PLACE AT A TIME — AND THE WORK STAYS WHERE IT WAS DONE.
 *
 * A gram travels. The ledger used to add it to every region it was ever placed
 * in and count it in all of them, so 16 machines read as 72 across 45 regions
 * (one machine in 13). Now a gram is HERE in exactly one region -- the one it was
 * most recently placed in -- and every other region it passed through keeps it as
 * a gram that worked there (here: false, now_in), with the work it signed there.
 * node_count counts the grams here; worked_here_count counts everyone.
 *
 * And a region is named by its pincode, not by an estimate (region-labels.mjs).
 * When that corrects a label, the region's address follows the correct name and
 * the old address is kept in url_aliases, so a link to it still lands here: an
 * address is a promise, and a promise kept by forwarding is still kept. A label
 * that was only re-estimated (label_source 'reported') never moves the address.
 */
function settleLedger(communities, directory) {
  const home = new Map();
  for (const c of communities) {
    for (const n of c.nodes || []) {
      if (!n.node_did) continue;
      const at = Date.parse(n.last_seen_at || '') || 0;
      const held = home.get(n.node_did);
      if (!held || at > held.at || (at === held.at && n.visible && !held.visible)) {
        home.set(n.node_did, { id: c.id, at, visible: !!n.visible });
      }
    }
  }
  for (const c of communities) {
    c.nodes = (c.nodes || []).map((n) => {
      const where = n.node_did ? home.get(n.node_did)?.id : c.id;
      const { now_in: _drop, ...rest } = n;
      return where && where !== c.id ? { ...rest, here: false, now_in: where } : { ...rest, here: true };
    });
    const here = c.nodes.filter((n) => n.here);
    c.node_count = here.length;
    c.worked_here_count = c.nodes.length;
    c.verified_count = here.filter((n) => n.confidence === 'verified').length;

    const label = labelFor(c, directory);
    c.city = label.city;
    c.state = label.state;
    c.label_source = label.label_source;
    const canonical = communitySlug(c);
    if (label.label_source !== 'reported' && c.url_slug && c.url_slug !== canonical) {
      c.url_aliases = [...new Set([...(c.url_aliases || []), c.url_slug])];
      c.url_slug = canonical;
    }
    if (c.url_aliases) {
      c.url_aliases = c.url_aliases.filter((a) => a !== c.url_slug);
      if (!c.url_aliases.length) delete c.url_aliases;
    }
  }
}

/**
 * A URL-safe segment from free text. Must stay byte-identical to slugify() in the
 * site's src/lib/regionTree.ts: the two compute the address of the same page, and a
 * page whose link and whose route disagree is a 404 either way round.
 */
function slugify(s) {
  return (
    String(s == null ? '' : s)
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-+|-+$)/g, '') || 'x'
  );
}

/** The city segment of a region's URL. Mirrors buildRegionTree's `${state}-${city}`. */
function communitySlug(c) {
  return slugify(`${c.state || ''}-${c.city || c.id || ''}`);
}

// When a node was really seen (its report, or a mesh sighting), else this run.
// last_seen_at used to be the run's own clock, so every region "was seen" every
// 15 minutes whether or not anything had reported (15 Nov 2026).
function seenAt(n, now) {
  const t = Date.parse(n?.last_seen || '');
  return Number.isFinite(t) ? new Date(t).toISOString() : now;
}

function newestSeen(nodes, now) {
  let best = '';
  for (const n of nodes || []) {
    const t = seenAt(n, '');
    if (t && t > best) best = t;
  }
  return best || now;
}

function mergeOne(prev, cur, now) {
  if (!prev) {
    return {
      ...cur,
      first_seen_at: now,
      last_seen_at: newestSeen(cur.nodes, now),
      url_slug: communitySlug(cur),
      nodes: cur.nodes.map((n) => ({ ...n, first_seen_at: now, last_seen_at: seenAt(n, now), visible: true })),
      bests: Object.fromEntries(Object.entries(cur.bests).map(([k, b]) => [k, { ...b, first_proved_at: now }])),
    };
  }

  const prevNodes = new Map((prev.nodes || []).map((n) => [n.node_did, n]));
  const nodes = [];
  const seenDids = new Set();
  for (const n of cur.nodes) {
    seenDids.add(n.node_did);
    const p = prevNodes.get(n.node_did);
    nodes.push({ ...n, first_seen_at: p?.first_seen_at || now, last_seen_at: seenAt(n, now), visible: true });
  }
  for (const p of prevNodes.values()) {
    if (seenDids.has(p.node_did)) continue;
    // Known here, not visible now. Its last_seen_at is how a reader dates it.
    nodes.push({ ...p, online: false, visible: false });
  }

  // High-water marks. Strictly greater, and only ever from a verified result.
  //
  // With one exception, which is not a regression: the SAME measurement —
  // identical payload_sha256, so byte-for-byte the same signed record — arriving
  // with provenance the held copy lacks. Before signing_payload_b64 was carried
  // through, every held best was a value plus a digest of bytes the reader did
  // not have; a strictly-greater rule would have kept those unverifiable copies
  // forever, because re-publishing the same measurement is by definition not an
  // improvement in value. The number does not change here. What changes is
  // whether a reader can check it, and more checkable at the same value is
  // always the record to keep.
  // Carried forward only for types that are still resource nets — see mergeBests.
  const bests = scrubHeldBests(prev.bests);
  for (const [resourceType, candidate] of Object.entries(cur.bests)) {
    const held = bests[resourceType];
    const sameMeasurement =
      held && candidate.payload_sha256 && candidate.payload_sha256 === held.payload_sha256;
    const gainsProvenance = sameMeasurement && !!candidate.signing_payload_b64 && !held.signing_payload_b64;
    if (!held || betterBest(resourceType, held, candidate) || gainsProvenance) {
      bests[resourceType] = { ...candidate, first_proved_at: held?.first_proved_at || now };
    }
  }

  return {
    ...cur,
    // A region seen this run only through work measured in it (a stub: nobody is
    // placed there now) keeps the label it already had.
    city: cur.city || prev.city || '',
    state: cur.state || prev.state || '',
    country: cur.country || prev.country || '',
    first_seen_at: prev.first_seen_at || now,
    last_seen_at: cur.nodes.length ? newestSeen(cur.nodes, now) : prev.last_seen_at || now,
    // The address this region is reachable at, fixed the first time we saw it.
    //
    // A node's city is ESTIMATED (two IP-geolocation providers, majority vote —
    // see epn-daemon internal/bench/location.go), and an estimate can change its
    // mind. On 2026-08-05 the estimate for pincode 800001 moved from Patna to
    // Bodh Gaya, and because the site builds its URL out of that label, the page
    // moved with it: /regions/in/bihar-patna/800001 stopped existing. A static
    // export cannot redirect, so the old address simply died.
    //
    // A label is a description and may be corrected. An address is a promise and
    // may not — not by an estimator changing its mind between two runs. So the
    // slug is frozen here on first sight, exactly as first_seen_at is, and a
    // later relabel changes what the page CALLS itself, never where it lives.
    // Correcting an address stays possible; it just has to be done on purpose,
    // by editing this field, rather than happening to a reader mid-crawl.
    url_slug: prev.url_slug || communitySlug(cur),
    node_count: nodes.length,
    // online/verified/reporter counts describe RIGHT NOW, over visible nodes only.
    online_count: cur.online_count,
    reporter_count: cur.reporter_count,
    verified_count: nodes.filter((n) => n.confidence === 'verified').length,
    nodes,
    bests,
  };
}

export function buildCommunities(nodes, generatedAt = new Date().toISOString(), meshViews = [], verified = [], rejected = []) {
  // Union reporters with DHT-seen peers, keyed on the node DID so the same
  // machine seen twice (its own report + a reporter's mesh view) is one node.
  const byDid = new Map();
  const addNode = (entry, isReporter) => {
    const ps = entry?.proof_snapshot;
    // The proof snapshot reaches a reporter over the DHT; the peer's own ad (did,
    // region) reaches it over the connection. When the DHT cannot hold records --
    // bootstrap-01 stuck as a DHT client on 2026-10-19 -- every peer arrived
    // without a snapshot and vanished from the site while the reporter still saw
    // it online. The ad says the same who and where, signed by the same key.
    const did = ps?.node_did || entry?.did;
    const region = ps?.region || entry?.region;
    // No pincode, no region: a placement that resolved only a country is not one.
    if (!did || !isRegionId(region?.community_id)) return;
    const existing = byDid.get(did);
    // A reporter's self-report wins over a second-hand DHT sighting: it is the
    // node speaking for itself, and it knows whether it is online.
    if (existing && !isReporter) return;
    // PRESENCE, WHEN IT IS ACTUALLY KNOWN.
    //
    // A reporter speaks for itself. A peer seen on the DHT used to be `null` —
    // "we cannot tell" — which was honest at the time, because a peer only appeared
    // in a mesh view while connected and vanished the moment it dropped. The daemon
    // now keeps away peers and reports online/last_seen for them, so a mesh sighting
    // carries real presence and `null` is reserved for a reporter on an older build
    // that genuinely says nothing.
    const meshKnows = !isReporter && entry.online !== undefined;
    // WHY IT IS AWAY, WHERE THE PEOPLE OF A REGION LOOK.
    //
    // A region page says "away · last seen ..." and stops, which is the least
    // useful half of the answer: a machine shut down on purpose, one that lost
    // power, and a laptop doing what laptops do at night are three different
    // situations and only one of them is worth anybody's evening. The daemon
    // records how the PREVIOUS session ended at every start, and reports its
    // power source; the fleet view has shown both for a while. Same facts,
    // same words, on the page a region's own people read.
    //
    // The limit is stated rather than papered over: the cause of the CURRENT
    // absence cannot be known until the gram comes back and says so.
    const fleet = fleetNode(did);
    byDid.set(did, {
      did,
      name: entry.name || null,
      online: isReporter ? entry.online === true : meshKnows ? entry.online !== false : null,
      // WHEN IT WAS SEEN, not when this run happened: a reporter's own report
      // time (checked_at), a mesh sighting's last_seen.
      last_seen: entry.last_seen || (isReporter ? entry.checked_at || null : null),
      reporter: isReporter,
      region,
      last_absence: fleet?.env?.absence?.kind || null,
      last_absence_detail: fleet?.env?.absence?.detail || null,
      power_source: fleet?.env?.power_source || null,
      os: fleet?.os || null,
      hardware_class: fleet?.probes?.hardware_class || null,
      measured: fleet?.probes?.measured ?? null,
      queued: fleet?.probes?.queued ?? null,
    });
  };
  for (const n of nodes) addNode(n, true);
  for (const view of meshViews) {
    if (!view || !Array.isArray(view.nodes)) continue;
    for (const n of view.nodes) addNode(n, false);
  }

  // Which community produced each verified result, and each rejected one.
  const communityOfDid = new Map([...byDid.values()].map((n) => [n.did, n.region.community_id]));
  const bestsByCommunity = new Map();
  for (const item of verified) {
    const r = item.signed_result.result;
    // Where the work was DONE, when the result says (every result signed since
    // epn-daemon's placement.go does); otherwise where its gram is now.
    const at = r.extra?.measured_in;
    const id = isRegionId(at) ? at : communityOfDid.get(r.node_did);
    if (!id || item.resource_type === 'inference') continue;
    if (!bestsByCommunity.has(id)) bestsByCommunity.set(id, new Map());
    if (isRetiredRecord(item.resource_type, r.unit)) continue;
    const top = bestsByCommunity.get(id).get(item.resource_type);
    if (!top || betterBest(item.resource_type, itemBestKey(top), itemBestKey(item))) {
      bestsByCommunity.get(id).set(item.resource_type, item);
    }
  }
  const rejectedByCommunity = new Map();
  for (const item of rejected) {
    const id = item.node_did ? communityOfDid.get(item.node_did) : null;
    if (!id) continue;
    if (!rejectedByCommunity.has(id)) rejectedByCommunity.set(id, []);
    rejectedByCommunity.get(id).push(item);
  }

  const byId = new Map();
  for (const n of byDid.values()) {
    const region = n.region;
    const id = region.community_id;
    const cur = byId.get(id) || {
      id,
      pincode: region.pincode || '',
      city: region.city || '',
      state: region.region || '',
      country: region.country_code || '',
      node_count: 0,
      online_count: 0,
      verified_count: 0,
      reporter_count: 0,
      nodes: [],
      bests: {},
      rejected_results: [],
    };
    cur.pincode = cur.pincode || region.pincode || '';
    cur.city = cur.city || region.city || '';
    cur.state = cur.state || region.region || '';
    cur.country = cur.country || region.country_code || '';
    cur.node_count += 1;
    // online is only known for reporters. A peer we saw on the DHT is not
    // counted online, because nobody asked it.
    if (n.online === true) cur.online_count += 1;
    if (n.reporter) cur.reporter_count += 1;
    if (region.confidence === 'verified') cur.verified_count += 1;
    cur.nodes.push({
      name: n.name,
      node_did: n.did,
      confidence: region.confidence || 'unknown',
      score: typeof region.score === 'number' ? region.score : null,
      online: n.online,
      reporter: n.reporter,
      // WHY IT IS AWAY, AND WHAT IT IS, where a region's own people read.
      // "away · last seen" is the least useful half of the answer: a machine
      // shut down on purpose, one that lost power, and a laptop asleep are
      // three situations and only one is worth somebody's evening. These come
      // from the gram's own record (absence kind, power source, class, its
      // measured/queued counts) and are null for a node this collector has
      // never had a snapshot of.
      last_absence: n.last_absence || null,
      last_absence_detail: n.last_absence_detail || null,
      power_source: n.power_source || null,
      os: n.os || null,
      hardware_class: n.hardware_class || null,
      measured: n.measured ?? null,
      queued: n.queued ?? null,
    });
    byId.set(id, cur);
  }

  // Work measured in a region no gram is placed in right now still belongs to it.
  for (const id of bestsByCommunity.keys()) {
    if (byId.has(id)) continue;
    const [country, pincode] = id.split('_');
    byId.set(id, {
      id, pincode, city: '', state: '', country,
      node_count: 0, online_count: 0, verified_count: 0, reporter_count: 0,
      nodes: [], bests: {}, rejected_results: [],
    });
  }
  for (const [id, community] of byId) {
    const bests = bestsByCommunity.get(id);
    if (bests) {
      for (const [resourceType, item] of bests) {
        community.bests[resourceType] = bestRecord(item, item.verification);
      }
    }
    community.rejected_results = rejectedByCommunity.get(id) || [];
  }

  const communities = [...byId.values()].sort(
    (a, b) => b.node_count - a.node_count || a.id.localeCompare(b.id)
  );
  return {
    generated_at: generatedAt,
    label:
      'communities derived from signed node proof_snapshot.region (community_id = IN_<pincode>); reporters and DHT-seen peers alike; bests are the highest verified signed result produced in that community',
    community_count: communities.length,
    communities,
  };
}

function meshNum(v) {
  return typeof v === 'number' && isFinite(v) ? v : 0;
}

function median(nums) {
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// loadMeshViews reads the per-reporter *.mesh.json files (each a node's DHT-known
// view of the network: peers + resource capacity + model benchmarks).
// AN EMPTY MESH REPORT IS A REPORT THAT DID NOT HAPPEN (15 Nov 2026). The
// reporter fell back to '{}' whenever its mesh read was slow, and pushed it over
// the last good view: every other report was empty, so the network's models,
// regions and rooms vanished and came back each half hour, and the site lost and
// regained ~500 pages with them. The last good view of each reporter is kept here
// and stands in for an empty one, for MESH_CARRY_MS at most; past that, nothing
// is assumed. A carried view says so (carried_from).
const MESH_LAST_DIR = 'data/mesh-last';
export const MESH_CARRY_MS = 2 * 3600e3;

// A PARTIAL REPORT IS NOT A SMALLER NETWORK EITHER. Since the reporter stopped
// pushing '{}', every other report still came back with the same grams but
// without what it reads from the DHT for them (proof snapshot, models, agent
// turns): the lookups had not answered in time. Those parts are filled in, gram
// by gram, from the last report that had them, each marked with when it was
// seen (carried_from) and never past MESH_CARRY_MS. A gram missing from the
// report is not added back: presence is what the report says.
const MESH_CARRY_KEYS = ['proof_snapshot', 'models', 'agent_turns'];

export function meshViewOrLast(view, last, now = Date.now()) {
  const has = (v) => v && Array.isArray(v.nodes) && v.nodes.length > 0;
  const lastAt = Date.parse(last?.generated_at || '');
  const fresh = (t) => Number.isFinite(t) && now - t <= MESH_CARRY_MS;
  if (!has(view)) {
    if (has(last) && fresh(lastAt)) return { view: { ...last, carried_from: last.generated_at }, keep: false };
    return { view, keep: false };
  }
  if (!has(last)) return { view, keep: true };
  const before = new Map(last.nodes.map((n) => [n.did, n]));
  const nodes = view.nodes.map((n) => {
    const l = before.get(n.did);
    if (!l) return n;
    let out = n;
    for (const k of MESH_CARRY_KEYS) {
      if (n[k] != null || l[k] == null) continue;
      const seen = (l.carried_from && l.carried_from[k]) || last.generated_at;
      if (!fresh(Date.parse(seen))) continue;
      if (out === n) out = { ...n, carried_from: {} };
      out[k] = l[k];
      out.carried_from[k] = seen;
    }
    return out;
  });
  return { view: { ...view, nodes }, keep: true, merged: true };
}

function loadMeshViews() {
  const files = existsSync(NODES_DIR)
    ? readdirSync(NODES_DIR).filter((f) => f.endsWith('.mesh.json'))
    : [];
  const out = [];
  for (const f of files) {
    let view = null;
    try {
      view = JSON.parse(readFileSync(`${NODES_DIR}/${f}`, 'utf8'));
    } catch {
      /* unreadable: treated like an empty report */
    }
    let last = null;
    try {
      last = JSON.parse(readFileSync(`${MESH_LAST_DIR}/${f}`, 'utf8'));
    } catch {
      /* none kept yet */
    }
    const r = meshViewOrLast(view, last);
    if (r.keep) {
      mkdirSync(MESH_LAST_DIR, { recursive: true });
      // The merged view, so a part carried once keeps its own carried_from and
      // expires on its own clock rather than being renewed by each report.
      writeFileSync(`${MESH_LAST_DIR}/${f}`, JSON.stringify(r.view));
    } else if (r.view && r.view.carried_from) {
      console.log(`[mesh] ${f}: empty report; the view from ${r.view.carried_from} stands in`);
    }
    if (r.view) out.push(r.view);
  }
  return out;
}

// Rough FP16 TFLOP/s per node by GPU class (order-of-magnitude estimate only) —
// enough to place the network on a TOP500 scale, clearly labelled as an estimate.
const GPU_TFLOPS = { nvidia: 80, amd: 45, apple: 15, intel: 4, none: 0 };
// Published TOP500 reference figures (HPL/LINPACK Rmax) from the official list.
// There is no free JSON API, so these are transcribed from top500.org and must
// be bumped when a new list ships. Attributed + disclaimed below; our own number
// is an independent estimate, not a TOP500 result.
// Source: https://top500.org/lists/top500/2024/11/ (November 2024, 64th list):
//   #1 El Capitan 1.742 EFlop/s · #500 entry 2.31 PFlop/s · total 11.72 EFlop/s.
const TOP500_REF = {
  as_of: 'TOP500 November 2024 (HPL/LINPACK Rmax)',
  source: 'https://top500.org/lists/top500/2024/11/',
  rank_1: { name: 'El Capitan', pflops: 1742 },
  rank_500_pflops: 2.31,
  list_sum_pflops: 11720,
  disclaimer:
    'TOP500 figures are from the published November 2024 list (© top500.org). This project is not affiliated with, sponsored by, or endorsed by TOP500. The network figure is an independent order-of-magnitude estimate from advertised capacity — not a LINPACK measurement.',
};
function estNodeTflops(n) {
  const gpu = GPU_TFLOPS[n.gpu_class || 'none'] ?? 0;
  const cpu = (meshNum(n.vcpu_seconds) / 3600) * 0.05; // ~0.05 TFLOP/s per vCPU
  return gpu + cpu;
}

// ── WHERE A BROWSER STARTS WHEN NOBODY SAID WHICH GRAM ──────────────────────
//
// The viewer has always had three ways to find a gram, in order of who knows
// best: an explicit ?addr=, the ?peers= of the grams holding THIS region, and
// peers.json beside the page for "any gram, when nobody said which".
//
// The third was never written. So opening a region whose holders list is empty
// -- which is four of the five regions the network has reached, because they
// have a gramx and not yet a baked scene -- ended at
//
//   epn: no peer list at .../world/viewer/peers.json (404)
//
// which reads like the network is down and means only that the fallback file
// was never generated. Nothing here is new information: mesh.json already
// carries every address every reporter knows, and among them are the ones a
// browser can dial. This publishes that subset in the shape the shell reads.
//
// UNSIGNED, AND SAFE FOR THE SAME REASON /v1/bootstrap IS. A peer id is inside
// every multiaddr and the noise handshake proves it, so a wrong address costs
// a failed dial and can never become a wrong peer. Everything fetched
// afterwards is content-addressed or signed by the identity named in it. This
// is a hint about where to knock, never an authority about what is true.
export function buildViewerPeers(mesh, generatedAt = new Date().toISOString()) {
  const peers = [];
  const seen = new Set();
  for (const n of (mesh && mesh.nodes) || []) {
    for (const a of n.addrs || []) {
      // Only what a browser has a transport for, AND ONLY FROM AN HTTPS PAGE.
      //
      // That second half is what makes this narrower than it looks. A circuit
      // is dialable through its relay, but only through the transport the hop
      // is named with -- so /tcp/.../p2p-circuit and /quic-v1/.../p2p-circuit
      // are a gram's addresses and never a page's. Plain /ws is worse than
      // useless here: the viewer is served over https and mixed content is
      // blocked outright, so it would spend a visitor's first seconds failing.
      //
      // What is left is webrtc-direct with a certhash (js-libp2p cannot verify
      // the offer without it) and secure websockets, in either position.
      const dialable =
        (a.includes('/webrtc-direct/') && a.includes('/certhash/')) || a.includes('/wss/');
      if (!dialable || seen.has(a)) continue;
      // A private address is reachable from the LAN it is on and nowhere else.
      // Kept OUT rather than sorted last: this file is fetched by strangers on
      // the public internet, and 172.28.x is a WSL host interface that will
      // never answer them.
      if (isPrivateMultiaddr(a)) continue;
      seen.add(a);
      peers.push(a);
    }
  }
  return {
    generated_at: generatedAt,
    label:
      'browser-dialable addresses for any gram, the last resort when neither ?addr= nor a region\'s holders named one',
    // The name the shell reads. Same shape as a gram's own GET /v1/bootstrap,
    // so one parser serves both and a page cannot care which it got.
    peers,
  };
}

// isPrivateMultiaddr reports whether an address is only reachable from inside
// some network. RFC1918, loopback, link-local and IPv6 ULA.
function isPrivateMultiaddr(a) {
  const m = /^\/ip4\/([0-9.]+)\//.exec(a);
  if (m) {
    const [x, y] = m[1].split('.').map(Number);
    return (
      x === 10 ||
      x === 127 ||
      (x === 172 && y >= 16 && y <= 31) ||
      (x === 192 && y === 168) ||
      (x === 169 && y === 254)
    );
  }
  const m6 = /^\/ip6\/([0-9a-fA-F:]+)\//.exec(a);
  if (m6) {
    const v = m6[1].toLowerCase();
    return v === '::1' || v.startsWith('fe80') || v.startsWith('fc') || v.startsWith('fd');
  }
  return false;
}

// buildMeshView unions the DHT-known nodes across every reporter's mesh view
// (by DID, keeping the richest entry) and summarizes network-wide resource
// capacity and model availability. Purely additive — never touches
// founders/network/bests.
export function buildMeshView(views, generatedAt = new Date().toISOString()) {
  const byDid = new Map();
  let reporterCount = 0;
  for (const view of views) {
    if (!view || !Array.isArray(view.nodes)) continue;
    reporterCount++;
    for (const n of view.nodes) {
      const did = n.did || n.DID;
      if (!did) continue;
      const prev = byDid.get(did);
      const nModels = Array.isArray(n.models) ? n.models.length : 0;
      const pModels = prev && Array.isArray(prev.models) ? prev.models.length : 0;
      if (!prev || nModels > pModels) byDid.set(did, n);
    }
  }
  let nodes = [...byDid.values()];
  // Ensure each node has a class field, defaulting to "community" (WP-5), and
  // normalise presence.
  //
  // ONLINE AND AWAY ARE DIFFERENT FACTS. The daemon now reports both (a peer whose
  // connection dropped is kept, marked away, with a last_seen) because deleting it
  // made the fleet look like it was constantly shedding members while every machine
  // was still running. A reporter on an older build sends neither field; those nodes
  // are treated as ONLINE, which is exactly what the old data meant — it only ever
  // contained connected peers.
  nodes = nodes.map((n) => ({
    ...n,
    class: n.class || "community",
    online: n.online === undefined ? true : !!n.online,
    last_seen: n.last_seen || null,
  }));
  const totals = {
    vram_gib: 0, ram_pool_gib: 0, vcpu_seconds: 0,
    storage_block_gib: 0, storage_object_gib: 0, egress_gbps: 0,
  };
  const onlineCount = nodes.filter((n) => n.online !== false).length;
  const models = new Map();
  // Network-wide settlement activity, summed from each node's SIGNED proof
  // snapshot (the mesh path), NOT from self-reported node files. This is how
  // inference/token/receipt counts from serving peers (who never run the
  // status reporter themselves) reach the public page — the bootstrap that
  // does report serves nothing, so without this the totals read all-zero.
  // Nodes are already deduped by DID above, so no double counting.
  const activity = {
    inferences_served: 0, tokens_served: 0, receipts_verified: 0,
    proofs_issued: 0, disputes_resolved: 0,
  };
  let estTflops = 0;
  for (const n of nodes) {
    // AN AWAY GRAM'S CAPACITY IS NOT AVAILABLE CAPACITY.
    //
    // Its VRAM, RAM, cores and egress are real, and they are on a machine nothing can
    // currently reach — summing them would advertise a network that can serve more
    // than it can. The node still APPEARS in the list, correctly marked away, because
    // "this gram exists and is asleep" is true and worth showing; what it must not do
    // is inflate what the network can do right now.
    //
    // Its historical ACTIVITY still counts: inferences served and receipts verified
    // are things that already happened, and they do not stop having happened because
    // a laptop closed.
    const present = n.online !== false;

    const pm = (n.proof_snapshot && n.proof_snapshot.metrics) || {};
    activity.inferences_served += meshNum(pm.inferences_served);
    activity.tokens_served += meshNum(pm.tokens_served);
    activity.receipts_verified += meshNum(pm.receipts_verified);
    activity.proofs_issued += meshNum(pm.proofs_issued);
    activity.disputes_resolved += meshNum(pm.disputes_resolved);

    if (!present) continue;

    estTflops += estNodeTflops(n);
    totals.vram_gib += meshNum(n.vram_gib);
    totals.ram_pool_gib += meshNum(n.ram_pool_gib);
    totals.vcpu_seconds += meshNum(n.vcpu_seconds);
    totals.storage_block_gib += meshNum(n.storage_block_gib);
    totals.storage_object_gib += meshNum(n.storage_object_gib);
    totals.egress_gbps += meshNum(n.egress_gbps);
    const nodeDid = n.did || n.DID || '';
    for (const m of n.models || []) {
      if (!m || !m.name) continue;
      const cur = models.get(m.name) || {
        name: m.name, providers: 0, total_free_slots: 0,
        best_effective_ctx: 0, best_declared_ctx: 0, max_vram_gib: 0,
        quants: new Set(), caps: {}, verified: false, provider_dids: new Set(),
        tokens_per_sec_samples: [],
      };
      cur.providers++;
      cur.total_free_slots += meshNum(m.free_slots);
      cur.best_effective_ctx = Math.max(cur.best_effective_ctx, meshNum(m.effective_ctx));
      cur.best_declared_ctx = Math.max(cur.best_declared_ctx, meshNum(m.ctx));
      cur.max_vram_gib = Math.max(cur.max_vram_gib, meshNum(m.vram_needed_gib));
      if (m.quant) cur.quants.add(m.quant);
      if (meshNum(m.tokens_per_sec) > 0) cur.tokens_per_sec_samples.push(meshNum(m.tokens_per_sec));
      // Capability provenance (EP&N foundation: declared vs measured). A measured
      // (node-signed) capability outranks a merely declared one.
      const measured = m.measured_caps || {};
      const declared = m.declared_caps || {};
      for (const k of ['tools', 'vision', 'audio', 'embedding', 'thinking', 'structured_output']) {
        if (measured[k]) cur.caps[k] = 'measured';
        else if (declared[k] && cur.caps[k] !== 'measured') cur.caps[k] = 'declared';
      }
      if (m.bench_digest) cur.verified = true; // a signed benchmark backs this model somewhere
      if (nodeDid) cur.provider_dids.add(nodeDid);
      models.set(m.name, cur);
    }
  }
  for (const k of Object.keys(totals)) totals[k] = +totals[k].toFixed(3);
  activity.displaced_cloud_usd = +((activity.tokens_served / 1e6) * CLOUD_RATE_USD_PER_1M).toFixed(2);
  activity.label = 'sum of signed per-node proof-snapshot counters across the DHT-known network';
  const estPflops = +(estTflops / 1000).toFixed(4);
  const top500 = {
    as_of: TOP500_REF.as_of,
    source: TOP500_REF.source,
    est_network_tflops: +estTflops.toFixed(2),
    est_network_pflops: estPflops,
    pct_of_rank_1: +((estPflops / TOP500_REF.rank_1.pflops) * 100).toFixed(4),
    pct_of_list_sum: +((estPflops / TOP500_REF.list_sum_pflops) * 100).toFixed(4),
    would_enter_top500: estPflops >= TOP500_REF.rank_500_pflops,
    rank_1: TOP500_REF.rank_1,
    rank_500_pflops: TOP500_REF.rank_500_pflops,
    list_sum_pflops: TOP500_REF.list_sum_pflops,
    disclaimer: TOP500_REF.disclaimer,
  };
  return {
    generated_at: generatedAt,
    label: 'DHT-known network, unioned across founder mesh reports',
    reporter_count: reporterCount,
    node_count: nodes.length,
    // Presence, published rather than inferred. node_count is every gram this
    // network knows; online_count is how many can be reached right now. A reader
    // showing only the first would repeat the mistake this whole change fixes.
    online_count: onlineCount,
    away_count: nodes.length - onlineCount,
    totals,
    activity,
    capacity: {
      vram_gib: totals.vram_gib,
      vcpu_seconds: totals.vcpu_seconds,
      est_tflops: +estTflops.toFixed(2),
      est_pflops: estPflops,
    },
    top500,
    models: [...models.values()]
      .map((m) => ({
        name: m.name,
        providers: m.providers,
        provider_count: m.provider_dids.size,
        total_free_slots: m.total_free_slots,
        best_effective_ctx: m.best_effective_ctx,
        best_declared_ctx: m.best_declared_ctx,
        max_vram_gib: +m.max_vram_gib.toFixed(2),
        quants: [...m.quants],
        caps: m.caps, // { tools: 'measured'|'declared', vision: ..., ... }
        verified: m.verified,
        best_tokens_per_sec: m.tokens_per_sec_samples.length
          ? +Math.max(...m.tokens_per_sec_samples).toFixed(2)
          : undefined,
        median_tokens_per_sec: m.tokens_per_sec_samples.length
          ? +median(m.tokens_per_sec_samples).toFixed(2)
          : undefined,
      }))
      .sort((a, b) => b.providers - a.providers || b.best_effective_ctx - a.best_effective_ctx),
    nodes,
  };
}

// ---------------------------------------------------------------------------
// Backfilling the signed bytes of already-published records
// ---------------------------------------------------------------------------
//
// Every best in data/bests.json and data/communities.json is a high-water mark:
// once a machine proves a number, that record is held until something beats it.
// Those records were published before signing_payload_b64 was carried through,
// so they hold a value, a signature, and a digest of bytes the reader does not
// have — and because re-publishing the same measurement is not an improvement in
// value, they would stay unverifiable forever. Most of the published corpus is in
// that state right now.
//
// The bytes are recoverable, because a signature match IS proof of
// byte-exactness. We rebuild the canonical payload from the `signed_result` we
// already publish, then verify the node's signature against the bytes we built.
// If it verifies, those bytes are necessarily the exact bytes the node signed —
// no other string could satisfy an ed25519 signature. If it does not, we attach
// nothing and the record stays honestly marked unverifiable. There is no path
// here that publishes bytes we have not proven correct.
//
// The one hard part is `ts`: Go writes a unix NANOSECOND int64, which exceeds
// 2^53, so JSON.parse rounds it and any naive re-serialization produces a
// different string (this is exactly the bug that would make a browser verifier
// report ~19% of honest records as tampered). readPublishedExact preserves those
// digits verbatim so the rebuilt bytes can match.

const BIG_INT_SENTINEL = "\u0000bigint:";

/**
 * Reads a published JSON file, preserving integers too large for a JS double as
 * their exact digits. Without this, `ts` is silently rounded on the way in and
 * the canonical bytes can never be rebuilt.
 */
function readPublishedExact(path) {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, 'utf8');
  try {
    return JSON.parse(text.replace(/:\s*(-?\d{16,})(?=\s*[,}\]])/g, `: "${BIG_INT_SENTINEL}$1"`));
  } catch {
    return null;
  }
}

/** Go's encoding/json shape for one value: object keys sorted, big ints raw. */
function goJSON(value) {
  if (typeof value === 'string' && value.startsWith(BIG_INT_SENTINEL)) {
    return value.slice(BIG_INT_SENTINEL.length);
  }
  if (Array.isArray(value)) return `[${value.map(goJSON).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${goJSON(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Rebuilds the exact bytes bench.Result.signingPayload() produced: struct field
 * order (metric, value, unit, ts, node_did), `extra` omitted when empty, map
 * keys sorted, no whitespace.
 */
function rebuildSigningPayload(result) {
  const fields = ['metric', 'value', 'unit', 'ts', 'node_did']
    .map((k) => `${JSON.stringify(k)}:${goJSON(result[k])}`)
    .join(',');
  const extra = result.extra && Object.keys(result.extra).length > 0 ? `,"extra":${goJSON(result.extra)}` : '';
  return Buffer.from(`{${fields}${extra}}`, 'utf8');
}

/**
 * The signed bytes of one already-published best, or '' if they cannot be proven.
 *
 * `exact` is the same record read through readPublishedExact (nanosecond `ts`
 * intact); `best` is the ordinary parse that will actually be written back out.
 * The sentinel-bearing copy is used only to rebuild and verify bytes — it must
 * never reach the output document, or a rounded `ts` would be replaced by a
 * sentinel string in published JSON.
 */
/**
 * Every nanosecond `ts` that could have been rounded to the one we hold.
 *
 * A previously-published file went through JSON.stringify on a JS double, so its
 * exact digits are already gone before we ever read it — readPublishedExact
 * cannot recover what the writer discarded. But the loss is bounded and small: at
 * ~1.78e18 the gap between representable doubles is 256, so the int64 the node
 * actually signed is within ±128 of the value we hold. That is a couple of
 * hundred candidates, and a signature tells us which one is right.
 *
 * This is a search, not a guess. ed25519 over a 32-byte digest makes a false
 * positive computationally impossible, so a candidate whose signature verifies is
 * the signed value — recovered, not assumed.
 */
function candidateTimestamps(ts) {
  const base = BigInt(String(ts).replace(BIG_INT_SENTINEL, ''));
  const out = [base];
  for (let d = 1n; d <= 256n; d++) out.push(base - d, base + d);
  return out;
}

function provenBytesFor(best, exact) {
  const result = exact?.signed_result?.result || best?.signed_result?.result;
  if (!best || best.signing_payload_b64 || !result || !best.signature) return '';
  try {
    const pub = publicKeyFromDID(result.node_did);
    const sig = signatureBuffer(best.signature);
    for (const ts of candidateTimestamps(result.ts)) {
      const payload = rebuildSigningPayload({ ...result, ts: `${BIG_INT_SENTINEL}${ts}` });
      if (!verifySignature(null, payload, pub, sig)) continue;
      // The signature already proves these bytes. This additionally catches a
      // record whose published digest disagrees with its own signed payload.
      const digest = createHash('sha256').update(payload).digest('base64');
      if (best.payload_sha256 && best.payload_sha256 !== digest) return '';
      return payload.toString('base64');
    }
    return '';
  } catch {
    return '';
  }
}

function backfillOneBest(best, exact) {
  const bytes = provenBytesFor(best, exact);
  return bytes ? { ...best, signing_payload_b64: bytes } : best;
}

/** Backfills every best in a published bests.json-shaped document. */
export function backfillBests(doc, exactDoc) {
  if (!doc?.resources) return doc;
  const resources = {};
  for (const [type, best] of Object.entries(doc.resources)) {
    resources[type] = backfillOneBest(best, exactDoc?.resources?.[type]);
  }
  return { ...doc, resources };
}

/** Backfills every best in every community of a published communities.json. */
export function backfillCommunities(doc, exactDoc) {
  if (!Array.isArray(doc?.communities)) return doc;
  const exactById = new Map((exactDoc?.communities || []).map((c) => [c.id, c]));
  return {
    ...doc,
    communities: doc.communities.map((c) => {
      const exact = exactById.get(c.id);
      return {
        ...c,
        bests: Object.fromEntries(
          Object.entries(c.bests || {}).map(([t, b]) => [t, backfillOneBest(b, exact?.bests?.[t])])
        ),
      };
    }),
  };
}

// ── WHICH REGIONS CAN BE WALKED THROUGH ─────────────────────────────────────
//
// communities.json answers "who is in this pincode", from where nodes say they
// are. That is a different question from "which pincode has a map", and until
// this the two never met: a machine reporting IN_500050 held the scene for
// 560100, so one had a page with no map and the other a map with no page.
//
// A gram is the only thing that knows both halves -- which region names it
// holds bytes for, and where those regions sit on the earth, which is inside
// the baked scene rather than in any registry. It publishes them on its
// snapshot (see /v1/regions); this unions them.
//
// HELD IS NOT THE SAME AS NAMED. A gram that knows a region's name but not its
// bytes is a lead worth following, not somewhere to fetch from -- and it has no
// geography to report, because the geography is in bytes it cannot read. Only
// a holder contributes centre and bbox, and only a holder is somewhere to dial.
/**
 * Only the addresses a browser can actually open.
 *
 * A gram advertises everything it listens on -- tcp, quic, ws. A browser can
 * use none of those: it needs webrtc-direct WITH a certhash (the fingerprint is
 * how it trusts a self-signed peer), or wss, and either of those may sit behind
 * a /p2p-circuit for a gram with no reachable port. Publishing the rest would
 * hand a visitor addresses that cannot be dialled and make the first seconds of
 * every map a series of failures.
 */
function browserDialable(addrs) {
  return (Array.isArray(addrs) ? addrs : []).filter(
    (a) =>
      typeof a === 'string' &&
      ((a.includes('/webrtc-direct/') && a.includes('/certhash/')) || a.includes('/wss'))
  );
}

export function buildRegions(nodes, generatedAt = new Date().toISOString(), meshViews = []) {
  const byPincode = new Map();
  // A gram DECLARES the regions it holds on its capability ad, which reaches
  // every peer it talks to and lands in each reporter's mesh view. That is the
  // whole reason no machine needs a reporter provisioned on it: the box that
  // bakes and the box that publishes do not have to be the same box.
  const fromMesh = [];
  for (const view of meshViews) {
    for (const n of view?.nodes || []) {
      if (!Array.isArray(n?.holds_regions) || n.holds_regions.length === 0) continue;
      fromMesh.push({
        checked_at: n?.last_seen || null,
        name: n.name || null,
        proof_snapshot: { node_did: n.did || null },
        region_peers: browserDialable(n.addrs),
        // A gram only ever declares what it HOLDS, so everything here is held.
        regions: n.holds_regions.map((r) => ({ ...r, held: true })),
      });
    }
  }
  // -- WHERE A GRAM IS, NOT ONLY WHAT IT HOLDS ------------------------------
  //
  // Everything above collects holds_regions: scenes a gram declares it HOLDS.
  // That is the right source for "can this be opened in 3D" and it is the wrong
  // one for "which regions exist", and the site has been asking the second
  // question of the first answer.
  //
  // The consequence was on the live site for a fortnight. Five grams resolved
  // real placements -- IN_400070 Maharashtra, IN_500001 and IN_500050
  // Telangana, IN_751002 Odisha, IN_800001 Bihar -- signed them, gossiped them,
  // and every one of them was published in the mesh view under `region`. None
  // appeared. The map showed one pincode, 560100, that no gram is in and which
  // no longer has a producer.
  //
  // A gram's placement is a region that EXISTS with no scene yet, which is a
  // truthful and useful thing to say. root_cid stays null, holders stays empty,
  // and the site can render it as a place the network reaches rather than a
  // place with a map. That distinction is already in the data model; it was
  // simply never populated from this side.
  for (const view of meshViews) {
    for (const n of view?.nodes || []) {
      const r = n?.region;
      const pin = String(r?.community_id || '').replace(/^[A-Z]{2}_/, '').trim();
      if (!pin) continue;
      fromMesh.push({
        checked_at: n?.last_seen || null,
        regions: [{
          pincode: pin,
          label: [r.city, r.region].filter(Boolean).join(', ') || null,
          root_cid: '',
          held: false,
        }],
      });
    }
  }

  for (const n of [...nodes, ...fromMesh]) {
    const list = Array.isArray(n?.regions) ? n.regions : [];
    const did = n?.proof_snapshot?.node_did || null;
    for (const r of list) {
      const pincode = String(r?.pincode || '').trim();
      const cid = String(r?.root_cid || '').trim();
      // A placement carries no CID and is still a real region. Only the
      // holder/geography block below needs a scene; the entry itself does not.
      const hasScene = cid.startsWith('sha256:');
      if (!pincode) continue;
      const seen = seenAt({ last_seen: n?.checked_at || n?.last_seen }, generatedAt);
      let e = byPincode.get(pincode);
      if (!e) {
        e = {
          pincode,
          label: null,
          centre: null,
          bbox: null,
          root_cid: null,
          holders: [],
          first_seen_at: generatedAt,
          last_seen_at: seen,
        };
        byPincode.set(pincode, e);
      }
      if (seen > e.last_seen_at || e.last_seen_at === generatedAt) e.last_seen_at = seen;
      // A NAME IS NOT GEOGRAPHY. The block below is guarded because centre,
      // bbox and root_cid may only come from a holder's own read of the scene.
      // A label is different: "Hyderabad, Telangana" is the gram's own signed
      // placement, and refusing it would leave five real regions listed as bare
      // pincodes purely because nobody has baked them yet.
      if (r.label && !e.label) e.label = r.label;
      if (!r.held || !hasScene) continue;
      // A holder's own read of the scene is the only source of geography.
      if (r.label && !e.label) e.label = r.label;
      if (Array.isArray(r.centre) && r.centre.length === 2 && !e.centre) e.centre = r.centre;
      if (Array.isArray(r.bbox) && r.bbox.length === 4 && !e.bbox) e.bbox = r.bbox;
      if (!e.root_cid) e.root_cid = cid;
      const peers = Array.isArray(n?.region_peers) ? n.region_peers : [];
      if (!e.holders.some((h) => h.node_did === did)) {
        e.holders.push({ node_did: did, name: n?.name || null, root_cid: cid, peers });
      }
    }
  }
  // NO LONGER FILTERED ON root_cid. A region a gram is IN is a region that
  // exists; whether it also has a scene is a second, separate fact the reader
  // can see from root_cid being null. Dropping it here is what made four states
  // invisible while the map showed one pincode nobody is in.
  const regions = [...byPincode.values()]
    .sort((a, b) => a.pincode.localeCompare(b.pincode));
  return {
    generated_at: generatedAt,
    label: 'regions the network reaches; root_cid is set only where a gram holds a baked 3D scene, and geography is read from that scene, never from a lookup table',
    region_count: regions.length,
    regions,
  };
}

// A region that was baked does not un-bake when the gram holding it sleeps --
// the same rule bests and communities already follow. Merge on pincode and keep
// the earliest first_seen_at.
export function mergeRegions(previous, current) {
  const prev = new Map((previous?.regions || []).map((r) => [r.pincode, r]));
  const out = new Map(prev);
  for (const r of current.regions || []) {
    const old = prev.get(r.pincode);
    out.set(r.pincode, old
      ? { ...old, ...r, first_seen_at: old.first_seen_at || r.first_seen_at }
      : r);
  }
  const regions = [...out.values()].sort((a, b) => a.pincode.localeCompare(b.pincode));
  return { ...current, region_count: regions.length, regions };
}

function main() {
  const { nodes, nodeHistories } = loadNodes();
  const meshViews = loadMeshViews();
  const out = buildAggregate(nodes, nodeHistories);
  const proof = buildProofOutputs(nodes, out.generated_at, meshViews);
  writeJsonStable('data/founders.json', out, out.generated_at);
  writeJsonStable('data/network.json', proof.network, out.generated_at);
  // Network-wide bests are MERGED with what was last published, not
  // regenerated: a signed measurement that verified is not un-measured when the
  // machine that made it goes to sleep.
  proof.bests = mergeBests(
    backfillBests(readPublished('data/bests.json'), readPublishedExact('data/bests.json')),
    proof.bests
  );
  writeJsonStable('data/bests.json', proof.bests, out.generated_at);
  const mesh = buildMeshView(meshViews, out.generated_at);
  writeJsonStable('data/mesh.json', mesh, out.generated_at);
  // The last-resort entry point for a browser that was given no gram.
  writeJsonStable('data/peers.json', buildViewerPeers(mesh, out.generated_at), out.generated_at);
  // Same for the community ledger. See mergeCommunityLedger: a region that a
  // node signed itself into happened, and it cannot un-happen because one
  // reporter stopped seeing it on the DHT.
  const previousCommunities = backfillCommunities(
    readPublished('data/communities.json'),
    readPublishedExact('data/communities.json')
  );
  const communities = mergeCommunityLedger(
    previousCommunities,
    buildCommunities(out.nodes, out.generated_at, meshViews, proof.verified, proof.rejected),
    loadDirectory()
  );
  writeJsonStable('data/communities.json', communities, out.generated_at);

  // Which of those regions can actually be opened in 3D, and who to ask.
  const regions = mergeRegions(
    readPublished('data/regions.json'),
    buildRegions(nodes, out.generated_at, meshViews)
  );
  writeJsonStable('data/regions.json', regions, out.generated_at);

  // The model matrix: what a model PROVED on real hardware, signature by signature.
  // Merge, never regenerate — a signed probe does not un-happen when its prober sleeps
  // (see mergeModels / mergeCommunityLedger). This is what stops the model matrix from
  // blinking empty and 404-ing /inference/models/[slug].
  const previousModels = readPublished('data/models.json');
  const models = mergeModels(previousModels, buildModels(out.nodes, out.generated_at, meshViews));
  // FILED BY TODAY'S CATALOG, BY REF, and given its build address
  // (/inferences/<family>/<member>/<build>). A build keeps the address it was
  // published under. See tools/model-filing.mjs.
  const previousBuilds = new Map(
    (previousModels?.models || []).filter((m) => m.build).map((m) => [m.name, { family: m.family, member: m.member, build: m.build }])
  );
  const filing = fileModelsByCatalog(models.models, models.families, previousBuilds);
  console.log(`[models] ${filing.filed} model(s) filed by the current catalog, ${filing.refiled} re-filed from where their gram signed them`);
  models.unplaced_models = models.models.filter((m) => !m.family).map((m) => m.name);
  writeJsonStable('data/models.json', models, out.generated_at);

  // The catalog's SEASONS: what the network proved, per artifact and hardware
  // class, this window and every window before it, with contributor counts.
  // Merged with the previously published copy of each season, never
  // regenerated wholesale (see tools/seasons.mjs). current.json is what every
  // gram reads to choose the least-covered artifact for its own hardware.
  // THE SEASON'S COST, CLASS AND DEMAND TABLES READ THE FLEET, NOT THE
  // FOUNDERS. out.nodes is the two founder nodes with proof snapshots; the
  // probe telemetry (hardware_class, probe_ms per model, download speed) is
  // in the collector's fleet snapshot, data/nodes/<collector>.fleet.json.
  // Passing founders left cost/class_variance/demand empty on every publish
  // and every gram's expected_hours blank -- backlog 10.
  writeSeasons(buildSeasons(models, models.families, out.generated_at, undefined, readFleetNodes()));

  // EVERY SEASON, ONE TABLE (tools/value-table.mjs): what was proved, what a
  // million tokens cost on each class, what is only estimated, and what the
  // hosted API and the licence say -- cited from data/catalog/market.json,
  // which `node tools/market.mjs refresh` keeps in CI.
  // THE MACHINE BEHIND EACH NUMBER (tools/machines.mjs): every gram's newest
  // verified CPU, memory, card and disk benchmark, kept across runs.
  const machineResults = [...collectSignedResults(nodes), ...collectMeshSignedResults(meshViews)]
    .filter((v) => verifySignedResult(v.signed_result, v.payload_b64).ok);
  const machines = buildMachines(machineResults, readMachines(), out.generated_at);
  writeJsonStable(MACHINES_PATH, machines, out.generated_at);
  // Every signed run, kept: the history behind each provider's activity.
  const runArchive = mergeRunArchive(readRunArchive(), models.models);
  writeFileSync(RUN_ARCHIVE_PATH, runArchive.map((r) => JSON.stringify(r)).join('\n') + (runArchive.length ? '\n' : ''));
  const valueTable = buildValueTable({
    seasons: readSeasons(), families: models.families, current: readCurrent(),
    market: readMarket(), evidence: models.models, machines, generatedAt: out.generated_at,
    fleet: readFleetNodes(), region: (code) => labelFor({ id: code }, loadDirectory()),
    history: runArchive,
    // The rooms each gram works in, from the last published gramx.json (built just below; one run behind).
    rooms: (() => { try { return JSON.parse(readFileSync('data/gramx.json', 'utf8')).rooms || []; } catch { return []; } })(),
  });
  writeJsonStable(TABLE_PATH, valueTable, out.generated_at);
  console.log('[value table]', JSON.stringify(valueTable.counts));

  // What each ROOM did, from the hours its grams each signed. Verified here and
  // re-verifiable in the browser from the same carried bytes.
  const gramx = buildGramxRooms(out.nodes, out.generated_at, meshViews, readTurnArchive(GRAMX_ARCHIVE_PATH));
  // Oldest hour first: a new hour is appended at the end rather than moving
  // every line of a 15 MB file.
  writeFileSync(
    GRAMX_ARCHIVE_PATH,
    gramx.archive.length ? [...gramx.archive].reverse().map((a) => JSON.stringify(a)).join('\n') + '\n' : ''
  );

  // What each AGENT did, from the digest each gram signed about its own. A separate
  // file from gramx.json because it answers a different question - what an agent did,
  // not what a room owes - and because a reader must never be tempted to add the two
  // resource totals together.
  //
  // The archive is the record; turns.json is DERIVED from it every run, never
  // accumulated into — so the published totals stay a function of statements that were
  // verified, and an agent whose gram is asleep keeps every turn it proved. See
  // mergeTurnArchive for why the per-epoch key is what makes that safe to add up.
  const { statements: turnStatements, rejected: turnsRejected } = collectVerifiedTurnStatements(
    out.nodes,
    meshViews
  );
  const turnArchive = mergeTurnArchive(readTurnArchive(TURN_ARCHIVE_PATH), turnStatements);
  writeFileSync(
    TURN_ARCHIVE_PATH,
    turnArchive.length ? turnArchive.map((s) => JSON.stringify(s)).join('\n') + '\n' : ''
  );
  // Newest first, so the bounded `signed` sample each agent carries on the page is its
  // freshest evidence. The archive above keeps the rest, and the totals are summed
  // from all of it regardless of what the sample holds.
  //
  // `rejected` is this run's, not the archive's: it describes what arrived today, and
  // an old rejection is not a standing accusation against a gram.
  const turns = rollAgentTurns([...turnArchive].reverse(), out.generated_at, turnsRejected);
  writeJsonStable('data/turns.json', turns, out.generated_at);

  // Private work, counted and context-free. Folded INTO gramx.json rather than a file
  // of its own: a reader asking "what did this network do" must see both halves at
  // once, or the public rooms read as the whole of it.
  gramx.private_work = buildPrivateWork(out.nodes, out.generated_at, meshViews);
  writeJsonStable('data/gramx.json', gramx, out.generated_at);
  console.log('private work: grams', gramx.private_work.gram_count,
    'resources', gramx.private_work.resources.length,
    'rejected', gramx.private_work.rejected);

  // A SIZE BUDGET, CHECKED EVERY RUN.
  //
  // This directory is committed on every aggregate - today roughly every 15 minutes.
  // Measured at 3 nodes it is already 1.1 MB, of which one file (mesh.json) is 66 KB
  // and scales linearly with the network: ~22 KB per node, so ~22 MB per commit at a
  // thousand grams, and gigabytes of git objects a day. That is a repository that
  // stops being clonable, and it would arrive gradually enough that nobody notices
  // the run it became a problem.
  //
  // A warning, not a failure: the honest response to "the network grew" is to change
  // what is published, not to stop publishing. But it must be SAID, in the log of the
  // run that crossed the line, rather than discovered later from a slow clone.
  // .jsonl counts too. The turn archive is the one published file that grows with
  // TIME rather than with the network — a line per agent per hour worked, kept because
  // the daemon's digest only reaches back seven days — so it is the last file that
  // should be able to cross this line unseen.
  const publishedBytes = readdirSync('data').filter((f) => /\.jsonl?$/.test(f))
    .reduce((n, f) => n + statSync('data/' + f).size, 0);
  const perNode = mesh.node_count > 0 ? Math.round(publishedBytes / mesh.node_count) : 0;
  console.log('published bytes:', publishedBytes, '(' + perNode + '/node)');
  if (publishedBytes > PUBLISH_BUDGET_BYTES) {
    console.warn(
      '\n!! data/ is ' + (publishedBytes / 1e6).toFixed(1) + ' MB, over the '
      + (PUBLISH_BUDGET_BYTES / 1e6).toFixed(1) + ' MB budget.\n'
      + '   Most of the weight is signed payloads carried so a browser can verify\n'
      + '   offline. The network already holds every one of them. Publish a REFERENCE\n'
      + '   (node DID + record key + payload hash) and let the proof page fetch the\n'
      + '   payload from the gram that signed it - the repo becomes an index, not an\n'
      + '   archive.\n'
    );
  }
  console.log(
    'agents:', turns.agent_count, 'turns:', turns.totals.turns, 'rejected digests:', turns.rejected,
    'archived statements:', turnArchive.length, `(+${turnStatements.length} seen this run)`
  );
  console.log('mesh nodes:', mesh.node_count, 'models:', mesh.models.length, 'communities:', communities.community_count);
  console.log('gramx rooms:', gramx.room_count, 'rejected statements:', gramx.rejected);
  console.log(
    'nodes:', out.node_count,
    'founders:', out.founder_count,
    'community:', out.community_count,
    'full:', out.full_founder_count,
    'displaced $:', out.totals.displaced_cloud_usd
  );
}

// Only run the file-system side when executed directly
// (`node tools/aggregate-founders.mjs`), not when imported by the test file.
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  main();
}
