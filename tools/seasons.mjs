// tools/seasons.mjs — the catalog's SEASONS, built from what the network signed.
//
// Founder's decision 2026-09-11 (epn-daemon/docs/CATALOG_SEASONS_AND_ENGINE_BRIDGES.md):
// the catalog proves itself in time-based cohorts and publishes on a cadence. A
// season file says, per artifact and per hardware class, what the fleet proved
// this window and everything before it — with how many grams contributed, so a
// number on a page is a verified floor and never a complete account.
//
// Inputs are the two things the aggregator already verifies and merges:
//   models.json   every signed model probe, per node, with its carried payload
//                 (hardware is inside the signed payload — os/arch/ram and, from
//                 epnd 4f0889d on, the card class and VRAM)
//   families      the catalog as the grams publish it: lineage (publisher /
//                 attribution / base / derivative), cohort and rung per artifact
//
// Nothing here scores. Downloads, likes and popularity do not appear. A publisher's
// row is a count of signed outcomes and the number of grams behind it.
//
// Files (data/catalog/seasons/):
//   <id>.json      one season, MERGED with the previously published copy of the same
//                  id (a closed season never loses a measurement because a node slept)
//   current.json   the open season plus `coverage` — ref → class → grams, cumulative
//                  over every season — which is what a gram reads to pick the least-
//                  covered artifact for its own hardware class
//   index.json     every season id with its counts, newest first

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { writeJsonStable } from './stable-write.mjs';
import { mediaOf } from './value-models.mjs';

// One cadence, mirrored from builtin.SeasonCadence (epn-daemon). Weekly = ISO week.
export const SEASON_CADENCE_DAYS = 7;
export const SEASONS_DIR = 'data/catalog/seasons';

/** ISO week id for a timestamp (ms or ns): "2026-W37". Same rule as builtin.SeasonID. */
export function seasonIdOf(ts) {
  const ms = ts > 1e14 ? Math.floor(ts / 1e6) : ts;
  const d = new Date(ms);
  // ISO week: Thursday of the same week decides the year.
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t - yearStart) / 86400000 + 1) / 7);
  if (SEASON_CADENCE_DAYS >= 14) return `${t.getUTCFullYear()}-F${String(Math.floor((week + 1) / 2)).padStart(2, '0')}`;
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** The window a season id covers, as ISO strings. */
export function seasonWindow(id) {
  const m = /^(\d{4})-W(\d{2})$/.exec(id);
  if (!m) return { starts_at: null, ends_at: null };
  const year = Number(m[1]);
  const week = Number(m[2]);
  // Monday of ISO week 1 is the Monday on or before Jan 4.
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const day = jan4.getUTCDay() || 7;
  const monday1 = new Date(jan4);
  monday1.setUTCDate(jan4.getUTCDate() - day + 1);
  const start = new Date(monday1);
  start.setUTCDate(monday1.getUTCDate() + (week - 1) * 7);
  const end = new Date(start);
  end.setUTCDate(start.getUTCDate() + 7);
  return { starts_at: start.toISOString(), ends_at: end.toISOString() };
}

/** RAM band as builtin's ramBand: powers of two, "16g". */
function ramBand(gib) {
  let band = 4;
  while (band < (gib || 0) && band < 4096) band *= 2;
  return `${band}g`;
}

/** Hardware class key, same rule as agent.ProbeHardware.HardwareClass. */
export function hardwareClassOf(hw) {
  if (!hw || !hw.os || !hw.arch) return 'unknown';
  return `${hw.os}/${hw.arch}/${hw.gpu || 'none'}/${ramBand(hw.ram_gib)}`;
}

function decodePayload(b64) {
  if (!b64) return null;
  try {
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

/** The catalog's artifacts by ref, with lineage and season order. */
function artifactIndex(families) {
  const idx = new Map();
  for (const f of families || []) {
    for (const m of f.members || []) {
      for (const a of m.artifacts || []) {
        if (!a?.ref) continue;
        idx.set(a.ref, {
          ref: a.ref, family: f.id, member: m.id, engine: a.engine || null, quant: a.quant || null,
          publisher: a.by || null, attribution: a.attribution || null, base: a.base || null,
          derivative: Boolean(m.derivative), cohort: Number.isInteger(a.cohort) ? a.cohort : null,
          rung: Number.isInteger(a.rung) ? a.rung : null, disk_mib: a.disk_mib || null,
        });
      }
      for (const alias of m.aliases || []) {
        if (!idx.has(alias)) idx.set(alias, { ref: alias, family: f.id, member: m.id, alias_of: m.id });
      }
    }
  }
  return idx;
}

/**
 * One signed probe becomes one observation: which artifact, which gram, which
 * hardware class, when, what it held. Only what the payload carries.
 */
function observations(models) {
  const out = [];
  for (const m of models?.models || []) {
    for (const n of m.nodes || []) {
      const p = decodePayload(n.probe_signing_payload_b64);
      if (!p || !n.node_did) continue;
      const extra = p.extra || {};
      const hw = extra.hardware && typeof extra.hardware === 'object' ? extra.hardware : null;
      const ts = Number(p.ts || n.probed_at || 0);
      const held = [];
      for (const [k, v] of Object.entries(n.capabilities || {})) if (v === true) held.push(k);
      out.push({
        ref: m.name, node_did: n.node_did, klass: hardwareClassOf(hw), ts,
        engine: extra.runtime || n.runtime || null,
        engine_backend: extra.runtime_backend || n.runtime_backend || null,
        joules_per_token: Number(n.joules_per_token) || null,
        energy_tier: n.energy_tier || null,
        effective_ctx: Number(extra.effective_ctx || n.effective_ctx || 0) || 0,
        ctx_stop: extra.ctx_stop || null,
        ctx_ladder: extra.probe_ctx_ladder || null,
        ctx_trained: Number(extra.ctx_trained) || null,
        ctx_affordable: Number(extra.ctx_affordable) || null,
        tokens_per_sec: Number(n.tokens_per_sec || 0) || 0,
        // A speech, music or video model's speed and its per-language scores
        // (founder, 30 Nov: a season kept only tokens a second, so every
        // speech result vanished from it).
        media: mediaOf(n.measurements),
        held: held.sort(),
        hw,
        // Signed demand proxy: the rolling throughput observation carries how
        // many tokens this node actually produced with the model.
        total_tokens: Number(n.total_tokens || 0) || 0,
      });
    }
  }
  return out;
}

function emptyClassRow() {
  return { grams: 0, held_probes: 0, tokens_per_sec_best: null, realtime_factor_best: null, languages: {}, effective_ctx_best: null, effective_ctx_stop: null, effective_ctx_ladder: null, ctx_trained: null, ctx_affordable: null, caps: {}, first_at: null, last_at: null, dids: new Set(), backends: new Set(), joules_per_token_best: null, energy_tier: null };
}

/** The lowest error rate per language, with the speed it was heard at; the fastest speed apart. */
function foldLanguages(into, langs) {
  for (const [code, l] of Object.entries(langs || {})) {
    const p = into[code];
    const fastest = Math.min(p?.realtime_factor_best ?? Infinity, l.realtime_factor_best ?? l.realtime_factor ?? Infinity);
    const better = !p || (l.error_rate != null && (p.error_rate == null || l.error_rate < p.error_rate));
    const row = better ? { error_rate: l.error_rate ?? null, realtime_factor: l.realtime_factor ?? null, clips: l.clips ?? null } : { ...p };
    row.realtime_factor_best = Number.isFinite(fastest) ? fastest : null;
    into[code] = row;
  }
  return into;
}

function fold(row, o) {
  row.dids.add(o.node_did);
  if (o.engine_backend) row.backends.add(o.engine_backend);
  // Energy: lowest joules per token wins within a tier, a better tier always.
  if (o.joules_per_token > 0) {
    const rank = { verified: 3, sensor: 2, modelled: 1 };
    const a = rank[row.energy_tier] || 0;
    const b = rank[o.energy_tier] || 0;
    if (row.joules_per_token_best === null || b > a || (b === a && o.joules_per_token < row.joules_per_token_best)) {
      row.joules_per_token_best = Number(o.joules_per_token.toFixed(3));
      row.energy_tier = o.energy_tier;
    }
  }
  row.held_probes += 1;
  if (o.tokens_per_sec > 0 && (row.tokens_per_sec_best === null || o.tokens_per_sec > row.tokens_per_sec_best)) row.tokens_per_sec_best = Number(o.tokens_per_sec.toFixed(2));
  if (o.media?.realtime_factor > 0 && (row.realtime_factor_best === null || o.media.realtime_factor < row.realtime_factor_best)) row.realtime_factor_best = o.media.realtime_factor;
  if (o.media) foldLanguages(row.languages, o.media.languages);
  if (o.effective_ctx > 0 && (row.effective_ctx_best === null || o.effective_ctx > row.effective_ctx_best)) {
    row.effective_ctx_best = o.effective_ctx;
    // The best proof's own account of itself travels with it.
    row.effective_ctx_stop = o.ctx_stop;
    row.effective_ctx_ladder = o.ctx_ladder;
    row.ctx_affordable = o.ctx_affordable;
  }
  if (o.ctx_trained && (!row.ctx_trained || o.ctx_trained > row.ctx_trained)) row.ctx_trained = o.ctx_trained;
  for (const c of o.held) row.caps[c] = (row.caps[c] || 0) + 1;
  const iso = o.ts ? new Date(o.ts > 1e14 ? Math.floor(o.ts / 1e6) : o.ts).toISOString() : null;
  if (iso && (!row.first_at || iso < row.first_at)) row.first_at = iso;
  if (iso && (!row.last_at || iso > row.last_at)) row.last_at = iso;
}

function finishRow(row) {
  return {
    grams: row.dids.size, held_probes: row.held_probes,
    tokens_per_sec_best: row.tokens_per_sec_best, effective_ctx_best: row.effective_ctx_best,
    ...(row.realtime_factor_best ? { realtime_factor_best: row.realtime_factor_best } : {}),
    ...(Object.keys(row.languages || {}).length ? { languages: Object.fromEntries(Object.entries(row.languages).sort()) } : {}),
    effective_ctx_stop: row.effective_ctx_stop, effective_ctx_ladder: row.effective_ctx_ladder,
    ctx_trained: row.ctx_trained, ctx_affordable: row.ctx_affordable,
    caps: Object.fromEntries(Object.entries(row.caps).sort()),
    // Which deliveries these proofs came from -- a host process beside the
    // GPU and a pod inside a VM are different machines for one engine.
    engine_backends: [...row.backends].sort(),
    joules_per_token_best: row.joules_per_token_best,
    energy_tier: row.energy_tier,
    first_at: row.first_at, last_at: row.last_at,
  };
}

/** Merge a previously published season's rows into fresh ones: counts never fall. */
function mergeRows(prev, cur) {
  if (!prev) return cur;
  const out = { ...cur };
  out.grams = Math.max(prev.grams || 0, cur.grams || 0);
  out.held_probes = Math.max(prev.held_probes || 0, cur.held_probes || 0);
  if (prev.tokens_per_sec_best !== null && prev.tokens_per_sec_best !== undefined && (out.tokens_per_sec_best === null || prev.tokens_per_sec_best > out.tokens_per_sec_best)) out.tokens_per_sec_best = prev.tokens_per_sec_best;
  if (prev.effective_ctx_best && (!out.effective_ctx_best || prev.effective_ctx_best > out.effective_ctx_best)) {
    out.effective_ctx_best = prev.effective_ctx_best;
    out.effective_ctx_stop = prev.effective_ctx_stop ?? null;
    out.effective_ctx_ladder = prev.effective_ctx_ladder ?? null;
    out.ctx_affordable = prev.ctx_affordable ?? null;
  }
  if (prev.ctx_trained && (!out.ctx_trained || prev.ctx_trained > out.ctx_trained)) out.ctx_trained = prev.ctx_trained;
  if (prev.realtime_factor_best > 0 && !(out.realtime_factor_best > 0 && out.realtime_factor_best <= prev.realtime_factor_best)) out.realtime_factor_best = prev.realtime_factor_best;
  if (prev.languages || cur.languages) {
    const langs = foldLanguages({ ...(cur.languages || {}) }, prev.languages || {});
    if (Object.keys(langs).length) out.languages = Object.fromEntries(Object.entries(langs).sort());
  }
  out.engine_backends = [...new Set([...(prev.engine_backends || []), ...(cur.engine_backends || [])])].sort();
  {
    const rank = { verified: 3, sensor: 2, modelled: 1 };
    const a = rank[out.energy_tier] || 0;
    const b = rank[prev.energy_tier] || 0;
    if (prev.joules_per_token_best && (!out.joules_per_token_best || b > a || (b === a && prev.joules_per_token_best < out.joules_per_token_best))) {
      out.joules_per_token_best = prev.joules_per_token_best;
      out.energy_tier = prev.energy_tier ?? null;
    }
  }
  out.caps = { ...cur.caps };
  for (const [k, v] of Object.entries(prev.caps || {})) out.caps[k] = Math.max(out.caps[k] || 0, v);
  if (prev.first_at && (!out.first_at || prev.first_at < out.first_at)) out.first_at = prev.first_at;
  if (prev.last_at && (!out.last_at || prev.last_at > out.last_at)) out.last_at = prev.last_at;
  return out;
}

/** The newest last_at over a ref's class rows ('' when none). */
function lastAtOf(byClass) {
  let last = '';
  for (const r of Object.values(byClass || {})) if (r && r.last_at && r.last_at > last) last = r.last_at;
  return last;
}

/**
 * A closed season, kept as published, plus any late evidence: a ref it does not
 * have yet, or one whose newest probe in the window is newer than any it holds.
 * Rows already there keep their lineage; counts never fall. Returns prev itself
 * when nothing is late, so the file is not touched.
 */
export function settleClosed(prev, refs, idx, grams) {
  const byRef = new Map((prev.artifacts || []).map((a) => [a.ref, a]));
  let late = false;
  for (const [ref, classes] of refs || []) {
    const fresh = {};
    for (const [k, row] of classes) fresh[k] = finishRow(row);
    const held = byRef.get(ref);
    if (held && lastAtOf(fresh) <= lastAtOf(held.by_class)) continue;
    late = true;
    const byClass = { ...(held?.by_class || {}) };
    for (const [k, row] of Object.entries(fresh)) byClass[k] = mergeRows(byClass[k], row);
    const sorted = Object.fromEntries(Object.entries(byClass).sort(([a], [b]) => a.localeCompare(b)));
    byRef.set(ref, held ? { ...held, by_class: sorted } : { ...(idx.get(ref) || { ref, family: null, member: null }), by_class: sorted });
  }
  if (!late) return prev;
  const artifacts = [...byRef.values()].sort((a, b) => a.ref.localeCompare(b.ref));
  const cohorts = {};
  for (const a of artifacts) if (Number.isInteger(a.cohort)) cohorts[a.cohort] = (cohorts[a.cohort] || 0) + 1;
  const classes = new Set(prev.contributors?.classes || []);
  for (const a of artifacts) for (const k of Object.keys(a.by_class || {})) classes.add(k);
  return {
    ...prev,
    contributors: { grams: Math.max(prev.contributors?.grams || 0, grams?.size || 0), classes: [...classes].sort() },
    counts: { ...(prev.counts || {}), artifacts: artifacts.length, by_cohort: cohorts },
    artifacts,
  };
}

/**
 * buildSeasons — every season the signed record spans, merged with what was
 * published before, plus current.json and index.json.
 *
 * Returns { files: Map<path, object>, current, index } so a caller (and a test) can
 * see what would be written without writing it.
 */
/**
 * WHAT PROVING COSTS, per hardware class and engine, from the fleet's own
 * clocks. Every measured row a gram reports carries pull_ms and probe_ms (its
 * residency ledger), and the report carries the gram's median download speed.
 * Medians per (class, engine), with sample counts. Operational data, not a
 * claim about any model: a gram with no samples of its own reads this to
 * expect what an artifact will cost it, which is what turns "remaining" into
 * an estimate instead of a trailing count (see the daemon's forecast).
 */
export function costTable(nodes, prior = null) {
  const probe = new Map(); // class -> engine -> ms[]
  const speed = new Map(); // class -> MiB/s[]
  // class -> engine -> { bw: [], perGiB: [] }: each gram's own decode
  // calibration (its report's `throughput`), so a gram with no build of a
  // size measured can price one from the class's rate, and the value table
  // can estimate every build for the class. epn-daemon throughput_estimate.go.
  const calib = new Map();
  const prices = new Map(); // class -> [token_prices]
  for (const n of nodes || []) {
    const p = n?.probes;
    const klass = p?.hardware_class || 'unknown';
    for (const [eng, t] of Object.entries(p?.throughput || {})) {
      if (!calib.has(klass)) calib.set(klass, new Map());
      const byEng = calib.get(klass);
      if (!byEng.has(eng)) byEng.set(eng, { bw: [], perGiB: [] });
      if (Number(t?.eff_bytes_per_sec) > 0) byEng.get(eng).bw.push(Number(t.eff_bytes_per_sec));
      if (Number(t?.ms_per_active_gib) > 0) byEng.get(eng).perGiB.push(Number(t.ms_per_active_gib));
    }
    if (p?.token_prices && Number(p.token_prices.threads) > 0) {
      if (!prices.has(klass)) prices.set(klass, []);
      prices.get(klass).push(p.token_prices);
    }
    if (Number(p?.download_mib_per_sec) > 0) {
      if (!speed.has(klass)) speed.set(klass, []);
      speed.get(klass).push(Number(p.download_mib_per_sec));
    }
    for (const m of p?.models || []) {
      if (m.state !== 'measured' || !(Number(m.probe_ms) > 0)) continue;
      // The catalog engine is what the planner prices by; the runtime name
      // (ollama-host, generation) is a fallback for reports that predate it.
      const eng = m.artifact_engine || m.engine || 'unknown';
      if (!probe.has(klass)) probe.set(klass, new Map());
      const byEng = probe.get(klass);
      if (!byEng.has(eng)) byEng.set(eng, []);
      byEng.get(eng).push(Number(m.probe_ms));
    }
  }
  const median = (xs) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
  };
  const out = {};
  for (const [klass, byEng] of probe) {
    out[klass] = out[klass] || { engines: {} };
    for (const [eng, xs] of byEng) out[klass].engines[eng] = { probe_ms_median: Math.round(median(xs)), samples: xs.length };
  }
  for (const [klass, byEng] of calib) {
    out[klass] = out[klass] || { engines: {} };
    for (const [eng, c] of byEng) {
      const row = out[klass].engines[eng] || {};
      if (c.bw.length) { row.eff_bytes_per_sec = Math.round(median(c.bw)); row.bandwidth_grams = c.bw.length; }
      if (c.perGiB.length) { row.ms_per_active_gib = Math.round(median(c.perGiB)); row.probe_rate_grams = c.perGiB.length; }
      if (row.probe_ms_median === undefined) { row.probe_ms_median = 0; row.samples = 0; }
      out[klass].engines[eng] = row;
    }
  }
  // The unit prices a class's grams meter at: the most common basis, so a
  // reader prices a historical rate the way metering would have.
  for (const [klass, xs] of prices) {
    out[klass] = out[klass] || { engines: {} };
    const key = (t) => JSON.stringify([t.threads, Boolean(t.gpu_backed), t.vcpu_second_uusd, t.gib_hour_uusd, t.gpu_second_uusd || 0, t.kwh_uusd, t.tariff_basis]);
    const count = new Map();
    for (const t of xs) count.set(key(t), (count.get(key(t)) || 0) + 1);
    const top = [...count.entries()].sort((a, b) => b[1] - a[1])[0][0];
    out[klass].token_prices = { ...xs.find((t) => key(t) === top), grams: xs.length };
  }
  for (const [klass, xs] of speed) {
    out[klass] = out[klass] || { engines: {} };
    out[klass].download_mib_per_sec_median = +median(xs).toFixed(1);
    out[klass].download_samples = xs.length;
  }
  return out;
}

/**
 * LEARNED CLASSES: where one hardware class hides two machines.
 *
 * A class is a bucket (os/arch/gpu/RAM band). Whether it is ONE kind of machine
 * is an empirical question the signed outcomes can answer: if the same
 * artifact runs at 3 tok/s on some members and 105 on others, the bucket is
 * hiding a dimension. This reports, per class, the spread of tok/s per ref
 * across its grams and the candidate dimension that separates the fast from
 * the slow (VRAM band or RAM band, whichever separates them cleanly). A split
 * is proposed when the two halves each spread less than half of the whole:
 * the halves explain the outcome better than the bucket did. Nothing is
 * split here -- the proposal is published for the daemon to read as data.
 *
 * A class with fewer than CLASS_SPLIT_MIN_GRAMS distinct grams never has a
 * split proposed: two halves of three machines is one machine on a side, and
 * one machine has no spread to compare.
 *
 * `applied` is the split currently in force per coarse class (from the
 * previous publication). For a class that is already split this reports the
 * INVERSE question against the same cut: have the halves converged -- each
 * half now spreads at least CLASS_MERGE_RATIO of the whole -- so the split
 * explains nothing and a merge is proposed. Proposals only; applying either
 * is classVarianceWithHistory's job, behind the oscillation window.
 */
export const CLASS_SPLIT_MIN_GRAMS = 4;
export const CLASS_MERGE_RATIO = 0.75;
/** Consecutive aggregates a split or merge proposal must hold before it is applied. */
export const CLASS_VARIANCE_WINDOW = 3;

export function classVariance(obs, applied = {}) {
  const byClassRef = new Map(); // class -> ref -> [{tps, hw, did}]
  for (const o of obs) {
    if (!(o.tokens_per_sec > 0) || !o.hw) continue;
    if (!byClassRef.has(o.klass)) byClassRef.set(o.klass, new Map());
    const refs = byClassRef.get(o.klass);
    if (!refs.has(o.ref)) refs.set(o.ref, []);
    refs.get(o.ref).push({ tps: o.tokens_per_sec, hw: o.hw, did: o.node_did });
  }
  const spread = (xs) => (xs.length < 2 ? 0 : Math.max(...xs) / Math.min(...xs));
  const halves = (list, dim, cut) => {
    const lo = list.filter((r) => Number(r.hw[dim] || 0) < cut).map((r) => r.tps);
    const hi = list.filter((r) => Number(r.hw[dim] || 0) >= cut).map((r) => r.tps);
    return { lo, hi };
  };
  const out = {};
  for (const [klass, refs] of byClassRef) {
    let worst = null;
    for (const [ref, rows] of refs) {
      const uniq = new Map(rows.map((r) => [r.did, r]));
      if (uniq.size < 3) continue;
      const list = [...uniq.values()];
      const whole = spread(list.map((r) => r.tps));
      if (!worst || whole > worst.spread) worst = { ref, spread: whole, list };
    }
    if (!worst) continue;
    const row = { ref: worst.ref, grams: worst.list.length, tps_spread: +worst.spread.toFixed(1), split: null, merge: null };
    const inForce = applied?.[klass] || null;
    if (inForce?.dimension && Number(inForce.at) > 0) {
      // Already split on this cut: does the cut still explain the spread?
      const { lo, hi } = halves(worst.list, inForce.dimension, Number(inForce.at));
      if (lo.length >= 2 && hi.length >= 2) {
        const sl = spread(lo), sh = spread(hi);
        const converged = sl >= worst.spread * CLASS_MERGE_RATIO && sh >= worst.spread * CLASS_MERGE_RATIO;
        row.merge = { dimension: inForce.dimension, at: Number(inForce.at), converged, below: { grams: lo.length, tps_spread: +sl.toFixed(1) }, above: { grams: hi.length, tps_spread: +sh.toFixed(1) } };
      }
      out[klass] = row;
      continue;
    }
    if (worst.list.length < CLASS_SPLIT_MIN_GRAMS) {
      out[klass] = row;
      continue;
    }
    for (const dim of ['vram_gib', 'ram_gib']) {
      const vals = [...new Set(worst.list.map((r) => Number(r.hw[dim] || 0)))].sort((a, b) => a - b);
      if (vals.length < 2) continue;
      for (let i = 1; i < vals.length; i++) {
        const cut = vals[i];
        const { lo, hi } = halves(worst.list, dim, cut);
        if (lo.length < 2 || hi.length < 2) continue;
        const sl = spread(lo), sh = spread(hi);
        if (sl < worst.spread / 2 && sh < worst.spread / 2) {
          row.split = { dimension: dim, at: cut, below: { grams: lo.length, tps_spread: +sl.toFixed(1) }, above: { grams: hi.length, tps_spread: +sh.toFixed(1) } };
          break;
        }
      }
      if (row.split) break;
    }
    out[klass] = row;
  }
  return out;
}

/**
 * THE OSCILLATION WINDOW. A split or merge changes how every gram of a class
 * keys itself, and a class with few grams can look split one week and not the
 * next. So a proposal is applied only after it has held for
 * CLASS_VARIANCE_WINDOW consecutive aggregates, and the proposals are carried
 * in the published row as `history` (newest last) so the next aggregate reads
 * them back from the previous current.json.
 *
 * Per coarse class the published row is:
 *   split     the split IN FORCE (what refinedClassOf and the daemon apply),
 *             or null
 *   proposed  what this aggregate saw: 'split' | 'merge' | 'hold'
 *   history   the last CLASS_VARIANCE_WINDOW proposals, each
 *             { at, proposal, dimension?, cut? }
 *   streak    how many consecutive entries of history agree with the newest
 *   halves    (when split) the two halves' spreads under the cut in force
 *
 * `prior` is the previous publication's class_variance (or undefined).
 */
export function classVarianceWithHistory(obs, prior, at = new Date().toISOString()) {
  const applied = {};
  for (const [klass, row] of Object.entries(prior || {})) if (row?.split?.dimension) applied[klass] = { dimension: row.split.dimension, at: Number(row.split.at) };
  const fresh = classVariance(obs, applied);
  const out = {};
  const classes = new Set([...Object.keys(fresh), ...Object.keys(applied)]);
  for (const klass of classes) {
    const seen = fresh[klass] || null;
    const inForce = applied[klass] || null;
    const prev = prior?.[klass] || {};
    let proposal;
    if (inForce) {
      proposal = seen?.merge?.converged ? { at, proposal: 'merge', dimension: inForce.dimension, cut: inForce.at } : { at, proposal: 'hold' };
    } else if (seen?.split) {
      proposal = { at, proposal: 'split', dimension: seen.split.dimension, cut: seen.split.at };
    } else {
      proposal = { at, proposal: 'hold' };
    }
    const same = (a, b) => a.proposal === b.proposal && (a.dimension || null) === (b.dimension || null) && (a.cut ?? null) === (b.cut ?? null);
    // A REPEATED PROPOSAL COUNTS, IT IS NOT RE-RECORDED. Appending the same
    // "hold" with this run's clock every 15 minutes rewrote current.json on every
    // aggregate (15 Nov 2026). The history keeps each change of mind with the
    // time it was first proposed; the streak counts consecutive runs agreeing,
    // capped at the window, so a settled class stops changing the file.
    const before = Array.isArray(prev.history) ? prev.history : [];
    const lastProposal = before[before.length - 1];
    let history;
    let streak = 0;
    if (lastProposal && same(lastProposal, proposal)) {
      history = before;
      let counted = Number.isInteger(prev.streak) ? prev.streak : 0;
      if (!counted) for (let i = before.length - 1; i >= 0 && same(before[i], proposal); i--) counted++;
      streak = Math.min(counted + 1, CLASS_VARIANCE_WINDOW);
    } else {
      history = [...before, proposal].slice(-CLASS_VARIANCE_WINDOW);
      streak = 1;
    }
    const held = streak >= CLASS_VARIANCE_WINDOW;
    let split = inForce ? (prev.split || inForce) : null;
    if (!inForce && proposal.proposal === 'split' && held) split = seen.split;
    if (inForce && proposal.proposal === 'merge' && held) split = null;
    const row = seen ? { ...seen } : { ref: prev.ref || null, grams: 0, tps_spread: null };
    delete row.merge;
    if (seen?.merge) row.halves = { below: seen.merge.below, above: seen.merge.above, converged: seen.merge.converged };
    out[klass] = { ...row, split, proposed: proposal.proposal, history, streak };
  }
  return out;
}

/**
 * DEMAND PER CELL, from signed throughput observations: how many tokens the
 * grams of a class actually produced with an artifact. Depth (the rest of
 * the ladder, the language tail, batch shapes) follows this, never an
 * authored list. Tokens, not requests: a request that produced nothing is not
 * demand anyone paid for.
 */
export function demandTable(obs, prior = null) {
  const out = {};
  for (const o of obs) {
    if (!(o.total_tokens > 0)) continue;
    out[o.ref] = out[o.ref] || {};
    out[o.ref][o.klass] = (out[o.ref][o.klass] || 0) + o.total_tokens;
  }
  // A GRAM THAT WENT TO SLEEP DID NOT UN-SERVE ITS TOKENS.
  //
  // Demand is built from the observations the fleet is reporting NOW, so the
  // moment a gram sleeps every token it ever served vanished from the table
  // and the refs it served dropped below their class median -- which is what
  // orders depth and places replicas. Cumulative is what the number always
  // meant: the highest total the network has ever recorded for this cell
  // stands until a larger one replaces it.
  for (const [ref, classes] of Object.entries(prior || {})) {
    for (const [klass, tokens] of Object.entries(classes || {})) {
      if (!(Number(tokens) > 0)) continue;
      out[ref] = out[ref] || {};
      out[ref][klass] = Math.max(Number(out[ref][klass] || 0), Number(tokens));
    }
  }

  return out;
}

/**
 * mergeCost carries a hardware class's operational medians across an aggregate
 * in which no gram of that class reported.
 *
 * THE SAME REASON DEMAND IS CUMULATIVE. costTable reads the live fleet
 * snapshot; a class whose only grams are asleep disappeared from the table
 * entirely, taking its probe medians and download speed with it -- and every
 * gram of that class then planned its queue with no basis at all, on a fact
 * the network had already measured. What is carried is marked with the
 * aggregate that last saw it, so a reader can tell a measurement from a
 * memory.
 */
export function mergeCost(fresh, prior, at) {
  const out = {};
  for (const [klass, row] of Object.entries(prior || {})) {
    out[klass] = { ...row, carried_from: row.carried_from || row.at || null };
  }
  for (const [klass, row] of Object.entries(fresh || {})) {
    const kept = out[klass] || {};
    const engines = { ...(kept.engines || {}) };
    for (const [eng, r] of Object.entries(row.engines || {})) engines[eng] = { ...r, at };
    out[klass] = {
      ...kept, ...row, engines, at,
      carried_from: null,
    };
  }

  return out;
}

/** The refined class key under a proposed split: "<coarse>/vram>=12" or "<coarse>/vram<12". */
export function refinedClassOf(coarse, hw, variance) {
  const split = variance?.[coarse]?.split;
  if (!split || !hw) return coarse;
  const v = Number(hw[split.dimension] || 0);
  const dim = split.dimension.replace('_gib', '');
  return `${coarse}/${dim}${v >= split.at ? '>=' : '<'}${split.at}`;
}

export function buildSeasons(models, families, generatedAt = new Date().toISOString(), previous = readSeasons(), nodes = [], priorCurrent = readCurrent()) {
  const idx = artifactIndex(families);
  const obs = observations(models);
  // LEARNED CLASSES, applied. The split is proposed from the coarse buckets,
  // held for CLASS_VARIANCE_WINDOW aggregates (history read back from the
  // previous current.json), and then used to key coverage, so a gram reading
  // class_variance derives the same refined key the season used
  // (agent.CurrentHardwareClass).
  const variance = classVarianceWithHistory(obs, priorCurrent?.class_variance, generatedAt);
  for (const o of obs) o.klass = refinedClassOf(o.klass, o.hw, variance);
  const now = seasonIdOf(Date.parse(generatedAt));

  // season -> ref -> class -> row
  const bySeason = new Map();
  const cumulative = new Map(); // ref -> class -> row (all seasons)
  const publishersBySeason = new Map(); // season -> publisher -> {held, dids}
  const gramsBySeason = new Map();
  for (const o of obs) {
    const sid = o.ts ? seasonIdOf(o.ts) : now;
    if (!bySeason.has(sid)) bySeason.set(sid, new Map());
    const refs = bySeason.get(sid);
    if (!refs.has(o.ref)) refs.set(o.ref, new Map());
    const classes = refs.get(o.ref);
    if (!classes.has(o.klass)) classes.set(o.klass, emptyClassRow());
    fold(classes.get(o.klass), o);
    if (!cumulative.has(o.ref)) cumulative.set(o.ref, new Map());
    const cc = cumulative.get(o.ref);
    if (!cc.has(o.klass)) cc.set(o.klass, emptyClassRow());
    fold(cc.get(o.klass), o);
    if (!gramsBySeason.has(sid)) gramsBySeason.set(sid, new Set());
    gramsBySeason.get(sid).add(o.node_did);
    const art = idx.get(o.ref);
    if (art?.publisher) {
      if (!publishersBySeason.has(sid)) publishersBySeason.set(sid, new Map());
      const pubs = publishersBySeason.get(sid);
      if (!pubs.has(art.publisher)) pubs.set(art.publisher, { held: 0, dids: new Set(), engines: {} });
      const row = pubs.get(art.publisher);
      row.held += 1;
      row.dids.add(o.node_did);
      if (art.engine) row.engines[art.engine] = (row.engines[art.engine] || 0) + 1;
    }
  }
  // The open season exists even before anything is measured in it.
  if (!bySeason.has(now)) bySeason.set(now, new Map());

  const files = new Map();
  const ids = [...bySeason.keys()].sort().reverse();
  const indexEntries = [];
  for (const sid of ids) {
    const prev = previous.get(sid) || null;
    // A CLOSED SEASON IS SETTLED (founder, 15 Nov 2026). It was rebuilt on every
    // run from today's catalog and today's classes, so a finished week's rows
    // were re-filed (member, quant, engine), its cohorts recounted and its
    // published_at moved, every 15 minutes. Once a season has been published
    // closed, it is kept exactly as it is; the only thing that may still enter
    // it is LATE EVIDENCE, a signed probe from inside its window that arrived
    // after it closed (a gram that slept through the end of the week), and that
    // is added beside the rows already there without re-filing them.
    if (prev && prev.open === false && sid !== now) {
      files.set(`${SEASONS_DIR}/${sid}.json`, settleClosed(prev, bySeason.get(sid), idx, gramsBySeason.get(sid)));
      const s = files.get(`${SEASONS_DIR}/${sid}.json`);
      indexEntries.push({ id: sid, open: false, starts_at: s.starts_at, ends_at: s.ends_at, grams: s.contributors?.grams || 0, artifacts: s.artifacts?.length || 0, publishers: s.publishers?.length || 0 });
      continue;
    }
    const prevRows = new Map();
    for (const a of prev?.artifacts || []) prevRows.set(a.ref, a.by_class || {});
    const refs = bySeason.get(sid);
    const artifacts = [];
    const seenRefs = new Set([...refs.keys(), ...prevRows.keys()]);
    for (const ref of [...seenRefs].sort()) {
      const art = idx.get(ref) || { ref, family: null, member: null };
      const classes = refs.get(ref) || new Map();
      const byClass = {};
      const classNames = new Set([...classes.keys(), ...Object.keys(prevRows.get(ref) || {})]);
      for (const k of [...classNames].sort()) {
        const cur = classes.has(k) ? finishRow(classes.get(k)) : { grams: 0, held_probes: 0, tokens_per_sec_best: null, effective_ctx_best: null, caps: {}, first_at: null, last_at: null };
        byClass[k] = mergeRows((prevRows.get(ref) || {})[k], cur);
      }
      artifacts.push({ ...art, by_class: byClass });
    }
    const pubs = publishersBySeason.get(sid) || new Map();
    const prevPubs = new Map((prev?.publishers || []).map((p) => [p.publisher, p]));
    const publisherNames = new Set([...pubs.keys(), ...prevPubs.keys()]);
    const publishers = [...publisherNames].sort().map((name) => {
      const cur = pubs.get(name);
      const before = prevPubs.get(name);
      const held = Math.max(cur?.held || 0, before?.held || 0);
      const grams = Math.max(cur?.dids?.size || 0, before?.grams || 0);
      const engines = { ...(before?.engines || {}) };
      for (const [e, n] of Object.entries(cur?.engines || {})) engines[e] = Math.max(engines[e] || 0, n);
      return { publisher: name, held, grams, engines };
    }).sort((a, b) => b.held - a.held || a.publisher.localeCompare(b.publisher));
    const grams = Math.max(gramsBySeason.get(sid)?.size || 0, prev?.contributors?.grams || 0);
    const classes = new Set(prev?.contributors?.classes || []);
    for (const refRows of refs.values()) for (const k of refRows.keys()) classes.add(k);
    const cohorts = {};
    for (const a of artifacts) if (Number.isInteger(a.cohort)) cohorts[a.cohort] = (cohorts[a.cohort] || 0) + 1;
    const season = {
      id: sid, cadence_days: SEASON_CADENCE_DAYS, ...seasonWindow(sid),
      open: sid === now, published_at: generatedAt,
      contributors: { grams, classes: [...classes].sort() },
      counts: { artifacts: artifacts.length, publishers: publishers.length, by_cohort: cohorts },
      artifacts, publishers,
      note: 'Every number is a signed measurement or a count of them. grams is how many distinct nodes contributed: a verified floor, not a complete account. Lineage (publisher, attribution, base, cohort, rung) is from the catalog and is not a measurement.',
    };
    files.set(`${SEASONS_DIR}/${sid}.json`, season);
    indexEntries.push({ id: sid, open: season.open, starts_at: season.starts_at, ends_at: season.ends_at, grams, artifacts: artifacts.length, publishers: publishers.length });
  }
  // Seasons that were published before but have no observation this run stay as they were.
  for (const [sid, prev] of previous) {
    if (!files.has(`${SEASONS_DIR}/${sid}.json`)) {
      files.set(`${SEASONS_DIR}/${sid}.json`, { ...prev, open: false });
      indexEntries.push({ id: sid, open: false, starts_at: prev.starts_at, ends_at: prev.ends_at, grams: prev.contributors?.grams || 0, artifacts: prev.artifacts?.length || 0, publishers: prev.publishers?.length || 0 });
    }
  }
  indexEntries.sort((a, b) => b.id.localeCompare(a.id));

  // current.json: the open season plus cumulative coverage for the grams.
  const coverage = {};
  for (const [ref, classes] of cumulative) {
    coverage[ref] = {};
    for (const [k, row] of classes) coverage[ref][k] = row.dids.size;
  }
  // Prior seasons' coverage counts too (a node that slept still measured).
  for (const [sid, prev] of previous) {
    if (sid === now) continue;
    for (const a of prev.artifacts || []) {
      coverage[a.ref] = coverage[a.ref] || {};
      for (const [k, row] of Object.entries(a.by_class || {})) coverage[a.ref][k] = Math.max(coverage[a.ref][k] || 0, row.grams || 0);
    }
  }
  // coverage_caps: one level finer -- ref -> class -> capability -> how many
  // probes proved it. A CELL of the probe-work plan is one entry here.
  const coverageCaps = {};
  for (const [ref, classes] of cumulative) {
    coverageCaps[ref] = {};
    for (const [k, row] of classes) coverageCaps[ref][k] = Object.fromEntries(Object.entries(row.caps).sort());
  }
  for (const [sid, prev] of previous) {
    if (sid === now) continue;
    for (const a of prev.artifacts || []) {
      coverageCaps[a.ref] = coverageCaps[a.ref] || {};
      for (const [k, row] of Object.entries(a.by_class || {})) {
        coverageCaps[a.ref][k] = coverageCaps[a.ref][k] || {};
        for (const [c, n] of Object.entries(row.caps || {})) coverageCaps[a.ref][k][c] = Math.max(coverageCaps[a.ref][k][c] || 0, n);
      }
    }
  }
  const current = {
    ...files.get(`${SEASONS_DIR}/${now}.json`),
    coverage,
    coverage_caps: coverageCaps,
    proving: provingNow(nodes),
    grams: gramProgress(nodes),
    grams_note: 'one row per gram: what it is, what its hardware can never reach, how far it has got, and its OWN priced estimate for the rest. There is no single fleet ETA, because a gram only proves what it can obtain.',
    modalities: modalities(nodes, files.get(`${SEASONS_DIR}/${now}.json`)),
    modalities_note: 'per engine: how many artifacts this season proved, on how many hardware classes, which capabilities came back, and how many artifact-slots the fleet currently cannot reach at all (no Apple Silicon for MLX, no schedulable card for vLLM, no cluster for the speech pods). An engine with zero proved and a large unreachable count has never been shown to work on this network -- a statement about the network, not about the models.',
    proving_note: 'proving is a LEASE, not a fact: what each gram said it was working on when it last reported. It expires on its own, confers nothing and is never coverage. It is here so the network can be watched working.',
    refusals: refusalTable(nodes, previous, now),
    refusals_note: 'refusals are signed facts about (artifact, class): gated, unloadable, or absent upstream. They are coverage of a kind -- the fleet learned it once -- and they sink the cell to the back of every gram of that class. A refusal lifts when its season closes and the engine that refused has moved on.',
    cost: mergeCost(costTable(nodes), priorCurrent?.cost, generatedAt),
    class_variance: variance,
    class_variance_note: `class_variance.<class>.split is the split in force; a split or merge is applied only after the same proposal held for ${CLASS_VARIANCE_WINDOW} consecutive aggregates (history), and a class with fewer than ${CLASS_SPLIT_MIN_GRAMS} grams never splits.`,
    demand: demandTable(obs, priorCurrent?.demand),
    demand_note: 'demand is tokens produced per artifact per class, from signed throughput observations; it orders depth, never existence.',
    contributors_note: 'grams and classes are what THIS window heard from; coverage, refusals, cost and demand carry across windows, because a gram going to sleep does not unmake what it measured.',
    cost_note: 'cost is operational: medians of node-reported pull/probe clocks per hardware class and engine, with sample counts. It is not a measurement of any model and is never ranked.',
  };
  const index = { generated_at: generatedAt, cadence_days: SEASON_CADENCE_DAYS, current: now, seasons: indexEntries };
  return { files, current, index };
}

/**
 * refusalTable: ref -> class -> {cause, grams, version, first_at, last_at}.
 *
 * ── WHY A REFUSAL IS PUBLISHED AT ALL ─────────────────────────────────────
 *
 * Coverage-first sends every gram of a class at the cells nobody has proved.
 * When a cell CANNOT be proved -- the repo is gated, the engine has no loader
 * for that architecture, the quant was never published -- every gram of the
 * class discovers that separately, once per season. Four grams lost four
 * hours each on the same sixteen Indic artifacts the night this was written.
 *
 * A refusal is as useful as a measurement and is signed the same way, so it
 * belongs in the season beside coverage. Only permanent causes appear: a
 * budget refusal is one machine's today, an engine outage is one minute's.
 */
export function refusalTable(nodes, previous = new Map(), now = '') {
  const PERMANENT = new Set(['gated', 'unloadable', 'unavailable']);
  const out = {};
  const note = (ref, klass, cause, at, version) => {
    if (!ref || !klass || !PERMANENT.has(cause)) return;
    out[ref] = out[ref] || {};
    const row = out[ref][klass] || { cause, grams: 0, version: version || '', first_at: at, last_at: at, dids: new Set() };
    row.cause = cause;
    if (at && (!row.first_at || at < row.first_at)) row.first_at = at;
    if (at && (!row.last_at || at > row.last_at)) row.last_at = at;
    if (version) row.version = version;
    out[ref][klass] = row;
  };
  for (const n of nodes || []) {
    const p = n?.probes;
    const klass = p?.hardware_class || '';
    for (const r of p?.refusals || []) {
      note(r.ref, r.class || klass, String(r.cause || ''), r.at || '', n.version || '');
      const row = out[r.ref]?.[r.class || klass];
      if (row && n.node_did) row.dids.add(n.node_did);
    }
  }
  // A refusal another gram published in an earlier season still stands until
  // that season closes AND the engine moves; carrying it forward is what
  // makes a gram that has never met the artifact step over it.
  for (const [sid, prev] of previous || []) {
    if (sid === now) continue;
    for (const [ref, classes] of Object.entries(prev.refusals || {})) {
      for (const [klass, row] of Object.entries(classes)) {
        if (!PERMANENT.has(row.cause)) continue;
        out[ref] = out[ref] || {};
        const cur = out[ref][klass];
        if (!cur) {
          out[ref][klass] = { ...row, dids: new Set() };
          out[ref][klass].grams = row.grams || 1;
        }
      }
    }
  }
  for (const classes of Object.values(out)) {
    for (const row of Object.values(classes)) {
      if (row.dids) {
        row.grams = Math.max(row.grams || 0, row.dids.size);
        delete row.dids;
      }
    }
  }

  return out;
}

/**
 * provingNow: what the network has a live claim on, gram by gram.
 *
 * ── A LEASE, PUBLISHED AS A LEASE ───────────────────────────────────────────
 *
 * Every other table here is a FACT: coverage, refusals, cost, demand, all of
 * them signed and cumulative. This one is the opposite and must read as such --
 * it is what each gram said it was working on when it last reported, it expires
 * on its own, it confers nothing and ranks nothing. It is published because a
 * network nobody can watch working looks like a network that is not working:
 * a reader gets "who is proving what, and where", from data the grams already
 * gossip, without opening a shell on anybody's laptop.
 *
 * Stale rows are dropped rather than shown as current -- a claim whose lease
 * has expired is not news about the present.
 */
export function provingNow(nodes, now = Date.now()) {
  const out = [];
  for (const n of nodes || []) {
    const c = n?.probes?.proving;
    if (!c?.ref) continue;
    const until = c.until ? Date.parse(c.until) : NaN;
    if (Number.isFinite(until) && until < now) continue;
    out.push({
      gram: String(n.node_did || '').slice(-6),
      ref: c.ref,
      family: c.family || null,
      member: c.member || null,
      class: c.class || n?.probes?.hardware_class || null,
      region: c.region || null,
      until: c.until || null,
    });
  }

  return out.sort((a, b) => a.ref.localeCompare(b.ref));
}

/**
 * gramProgress: one row per gram -- what it is, what it can reach, how far it
 * has got, and when it expects to finish.
 *
 * ── THE QUESTION A FOUNDER ACTUALLY ASKS ────────────────────────────────────
 *
 * "How long until the catalog is proved" has no single answer, and publishing
 * one number would be a lie of convenience. A gram proves the artifacts its
 * hardware can obtain: a Windows box with no Apple Silicon will never measure
 * an MLX build, and a machine with no schedulable card will never measure a
 * vLLM one. So progress is per gram, and the unreachable count is published
 * beside it rather than hidden inside a percentage.
 *
 * expected_hours is the gram's OWN priced estimate -- the sum over its queue
 * of what each artifact should cost it, from its own clocks or from machines
 * of its class. eta_hours is the trailing count, kept beside it because they
 * disagree in a way that is informative: a machine that measured twice
 * yesterday reports 1668 trailing hours and 24 priced ones, and the priced one
 * is the one a person can plan with.
 */
export function gramProgress(nodes) {
  const out = [];
  for (const n of nodes || []) {
    const p = n?.probes;
    if (!p || p.queued == null) continue;
    const unreachable = Object.values(p.unobtainable || {}).reduce((a, b) => a + (Number(b) || 0), 0);
    out.push({
      gram: String(n.node_did || '').slice(-6),
      os: n.os || null,
      class: p.hardware_class || null,
      ...presence(n),
      engines: Object.keys(p.engines || {}).sort(),
      artifacts: p.artifacts ?? null,
      measured: p.measured ?? 0,
      failed: p.failed ?? 0,
      queued: p.queued ?? 0,
      unreachable,
      unreachable_by_engine: p.unobtainable || {},
      expected_hours: p.outlook?.expected_hours ?? null,
      expected_basis: p.outlook?.expected_basis ?? null,
      eta_hours: p.outlook?.eta_hours ?? null,
      blocked: p.outlook?.blocked || null,
    });
  }

  return out.sort((a, b) => b.measured - a.measured || a.gram.localeCompare(b.gram));
}

/**
 * presence: online or not, for how long, and the last cause anyone can name.
 *
 * ── "OFFLINE" WITHOUT A CAUSE SENDS SOMEBODY TO A MACHINE ───────────────────
 *
 * A fleet row that says a gram is not here answers the least useful half of
 * the question. The daemon already records, at every start, how the PREVIOUS
 * session ended -- clean_stop (asked to), unclean_stop (power loss, a hard
 * reset, a crash), restart (a supervisor bounce) -- and it carries the power
 * source and how long the machine had been awake. Published together those
 * say the thing a person actually wants: this one was shut down on purpose,
 * that one lost power, this laptop on battery has almost certainly gone to
 * sleep.
 *
 * The honest limit, stated rather than papered over: the cause of the CURRENT
 * absence cannot be known until the gram comes back and reports it. What is
 * published while it is away is the last cause anyone can name, labelled as
 * being about the previous gap.
 */
function presence(n, now = null) {
  // Against the moment the COLLECTOR looked, not the aggregate's own clock.
  const snap = n?.snapshot_at ? Date.parse(n.snapshot_at) : NaN;
  now = now ?? (Number.isFinite(snap) ? snap : Date.now());
  const seen = n?.last_seen ? Date.parse(n.last_seen) : NaN;
  const minutes = Number.isFinite(seen) ? Math.max(0, Math.round((now - seen) / 60000)) : null;
  const absence = n?.env?.absence || null;
  const battery = n?.env?.power_source === 'battery';
  // EVIDENCE, NOT ONLY A HUNCH. A machine that has demonstrably dozed while
  // running -- the daemon notices the wall clock jumping past the monotonic one
  // and reports how long -- is a machine that sleeps. Saying so turns "on
  // battery, so probably asleep" into an observation about THIS machine.
  const slept = Number(n?.env?.slept_seconds || 0);

  // Three heartbeats is the threshold: a gram reports every few minutes, so
  // ten is late rather than gone, and half an hour is gone.
  let state = 'online';
  if (minutes == null) state = 'unknown';
  else if (minutes >= 30) state = 'offline';
  else if (minutes >= 10) state = 'quiet';

  // WHEN IT WENT AWAY, NOT FOR HOW LONG. A minutes-away counter (and the
  // collector's own clock, as_of) changed on every aggregate while nothing about
  // the gram did, so current.json and the page showing it were rewritten every
  // 15 minutes (15 Nov 2026). The reader works out "how long" from away_since.
  return {
    state,
    away_since: state === 'online' ? null : n?.last_seen || null,
    last_seen: n?.last_seen || null,
    // What ENDED the previous session, from the gram's own record.
    last_absence: absence?.kind || null,
    last_absence_detail: absence?.detail || null,
    power_source: n?.env?.power_source || null,
    awake_seconds: n?.env?.awake_seconds ?? null,
    // Said plainly, and only where the evidence supports it.
    slept_seconds: slept || null,
    likely: likelyAway(state, battery, slept, absence?.kind || null),
  };
}

// likelyAway says what is probably happening, and only where the machine's own
// record supports it. Silence about a machine that has never been seen to sleep
// and is on mains is the honest answer, not a guess dressed as one.
function likelyAway(state, battery, slept, lastAbsence) {
  if (state === 'online') return null;
  // The gram's own verdict beats any inference: a session that recorded
  // dozing and was never seen again says so itself.
  if (lastAbsence === 'slept_away') {
    return 'its last session was asleep and did not come back — a lid left shut, or the power went while suspended';
  }
  if (slept > 0 && battery) {
    return `this machine sleeps (${Math.round(slept / 60)} min during its last session) and is on battery — most likely asleep`;
  }
  if (slept > 0) {
    return `this machine sleeps (${Math.round(slept / 60)} min during its last session) — most likely asleep`;
  }
  if (battery) return 'a laptop on battery — most likely asleep';

  return null;
}

/**
 * modalities: what the catalog asks of each kind of engine, and how much of it
 * has been proved.
 *
 * A reader cannot tell from a coverage table whether VIDEO models run at all,
 * which is the first thing anyone asks about them. This groups the season's
 * own artifacts by engine -- diffusers, vision-task, audiogen, ollama, vllm,
 * mlx, speech -- with the capabilities actually proved on each, so "do video
 * models work here" has an answer that is a measurement rather than a guess.
 */
export function modalities(nodes, current) {
  const byEngine = new Map();
  const touch = (e) => {
    if (!byEngine.has(e)) {
      byEngine.set(e, { engine: e, proved_artifacts: 0, measured: 0, unreachable: 0, capabilities: {}, grams: new Set() });
    }

    return byEngine.get(e);
  };
  for (const a of current?.artifacts || []) {
    if (!a.engine) continue;
    const row = touch(a.engine);
    row.proved_artifacts++;
    for (const [klass, by] of Object.entries(a.by_class || {})) {
      row.measured += by.grams || 0;
      row.grams.add(klass);
      for (const [c, n] of Object.entries(by.caps || {})) row.capabilities[c] = (row.capabilities[c] || 0) + n;
    }
  }
  for (const n of nodes || []) {
    for (const [engine, count] of Object.entries(n?.probes?.unobtainable || {})) {
      touch(engine).unreachable += Number(count) || 0;
    }
  }

  return [...byEngine.values()]
    .map((r) => ({ ...r, classes: r.grams.size, grams: undefined }))
    .sort((a, b) => b.proved_artifacts - a.proved_artifacts || a.engine.localeCompare(b.engine));
}

/** Previously published seasons, by id. */
export function readSeasons(dir = SEASONS_DIR) {
  const out = new Map();
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const m = /^(\d{4}-[WF]\d{2})\.json$/.exec(name);
    if (!m) continue;
    try {
      out.set(m[1], JSON.parse(readFileSync(`${dir}/${name}`, 'utf8')));
    } catch {
      // an unreadable prior season is rebuilt from the record; nothing is lost
    }
  }
  return out;
}

/** The previously published current.json, or null: the class-variance history lives there. */
export function readCurrent(dir = SEASONS_DIR) {
  const path = `${dir}/current.json`;
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null; // an unreadable history starts the window over; nothing else is lost
  }
}

/** Write what buildSeasons returned. */
export function writeSeasons({ files, current, index }, dir = SEASONS_DIR) {
  mkdirSync(dir, { recursive: true });
  // Only what changed is written: see tools/stable-write.mjs.
  for (const [path, obj] of files) writeJsonStable(path, obj);
  writeJsonStable(`${dir}/current.json`, current);
  writeJsonStable(`${dir}/index.json`, index);
}
