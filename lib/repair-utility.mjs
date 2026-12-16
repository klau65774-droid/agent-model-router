// Zero-dependency runtime loader, validator, and IIA-safe utility ranker for repair-utility.v1.json.
// Loads at most once per process, fails closed on any schema/hash/numeric fault, never mutates legacy scores.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { FEATURE_CODE_HASH, FEATURE_NAMES, FEATURE_SCHEMA, extractRepairFeatures } from './repair-features.mjs'
import { MODEL_META_VERSION } from './repair-model-meta.mjs'
import { EVIDENCE_TIERS, evaluateRepairEligibility } from './repair-eligibility.mjs'

const BUNDLE_URL = new URL('../models/repair-utility.v1.json', import.meta.url)
const EXPECTED_FEATURES = FEATURE_NAMES.length
const EXPECTED_WEIGHTS = EXPECTED_FEATURES + 1
const EXPECTED_TAU = 1 / 3

let cachedBundle = null

function isFiniteArray(arr, len) {
  return Array.isArray(arr) && arr.length === len && arr.every(v => typeof v === 'number' && Number.isFinite(v))
}

function round(v, digits = 6) {
  const f = 10 ** digits
  return Math.round(v * f) / f
}

function dot(a, b) {
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i] * b[i]
  return s
}

/**
 * Strictly validate a repair-utility JSON bundle, including SHA-256 content integrity,
 * featureCodeHash alignment, dimensions, finiteness, and fixed prior invariants.
 */
export function validateRepairBundle(raw) {
  const fail = reason => ({ valid: false, reason })
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('bundle_not_object')
  if (raw.schemaVersion !== 1) return fail('unsupported_schema_version')
  if (raw.featureSchema !== FEATURE_SCHEMA) return fail('feature_schema_mismatch')
  if (raw.featureCodeHash !== FEATURE_CODE_HASH) return fail('feature_code_hash_mismatch')
  if (raw.modelMetaVersion !== MODEL_META_VERSION) return fail('model_meta_version_mismatch')
  if (typeof raw.contentSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(raw.contentSha256)) {
    return fail('invalid_content_sha256')
  }

  // Verify exact SHA-256 over payload excluding contentSha256
  const { contentSha256, ...payload } = raw
  const computed = createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex')
  if (computed !== contentSha256) return fail('content_sha256_mismatch')

  const norm = raw.normalization
  if (!norm || typeof norm !== 'object') return fail('missing_normalization')
  if (!Number.isFinite(norm.clip) || norm.clip <= 0 || norm.clip > 10) return fail('invalid_clip')
  if (!isFiniteArray(norm.mean, EXPECTED_FEATURES)) return fail('invalid_mean')
  if (!isFiniteArray(norm.std, EXPECTED_FEATURES) || norm.std.some(s => s <= 0)) return fail('invalid_std')

  const base = raw.sharedBase
  if (!base || typeof base !== 'object') return fail('missing_shared_base')
  if (base.fixedPhi !== 0) return fail('invalid_fixed_phi')
  if (!Number.isFinite(base.fixedTau) || Math.abs(base.fixedTau - EXPECTED_TAU) > 1e-12) return fail('invalid_fixed_tau')
  if (!Number.isFinite(base.referenceUnitPriceUsd) || base.referenceUnitPriceUsd <= 0) return fail('invalid_ref_price')
  if (!Number.isFinite(base.duanSmear) || base.duanSmear <= 0) return fail('invalid_duan_smear')
  if (!Number.isFinite(base.costFloorUsd) || base.costFloorUsd <= 0) return fail('invalid_cost_floor')
  if (!isFiniteArray(base.gainBeta, EXPECTED_WEIGHTS)) return fail('invalid_gain_beta')
  if (!isFiniteArray(base.costGamma, EXPECTED_WEIGHTS)) return fail('invalid_cost_gamma')

  const zs = raw.zeroShot
  if (!zs || typeof zs !== 'object') return fail('missing_zero_shot')
  if (!Number.isFinite(zs.eta) || zs.eta <= 0) return fail('invalid_zero_shot_eta')
  if (!Number.isFinite(zs.lambdaUsd) || zs.lambdaUsd < 0) return fail('invalid_zero_shot_lambda')

  if (!Array.isArray(raw.pairedProfiles)) return fail('missing_paired_profiles')
  for (const prof of raw.pairedProfiles) {
    if (!prof || typeof prof !== 'object' || typeof prof.profileId !== 'string') return fail('invalid_paired_profile')
    if (!Number.isFinite(prof.lambdaUsd) || prof.lambdaUsd < 0) return fail('invalid_paired_lambda')
    if (!prof.residuals || typeof prof.residuals !== 'object') return fail('invalid_paired_residuals')
    const keys = Object.keys(prof.residuals)
    if (keys.length < 2) return fail('too_few_paired_models')
    for (const k of keys) {
      const r = prof.residuals[k]
      if (!r || !isFiniteArray(r.gainBeta, EXPECTED_WEIGHTS) || !isFiniteArray(r.costBeta, EXPECTED_WEIGHTS)) {
        return fail('invalid_residual_vectors')
      }
    }
  }

  return { valid: true, ...raw }
}

/**
 * Load and validate the bundled models/repair-utility.v1.json at most once per process.
 */
export function loadRepairBundle() {
  if (cachedBundle !== null) return cachedBundle
  try {
    const raw = JSON.parse(readFileSync(BUNDLE_URL, 'utf8'))
    cachedBundle = validateRepairBundle(raw)
  } catch {
    cachedBundle = { valid: false, reason: 'bundle_load_failed' }
  }
  return cachedBundle
}

/**
 * Pure IIA-safe evaluation of candidate utilities given a validated bundle, extracted B7 features,
 * resolved candidate metadata, and evidence tier.
 *
 * Notice:
 *   utilityScore(m) = theta_m * g(z) + delta_m(z) - lambdaFrozen * C_m(z)
 * depends ONLY on candidate m's own parameters and frozen bundle constants (strict IIA!).
 */
export function scoreRepairCandidates({ bundle, features, poolMeta, evidenceTier, pairedProfile = null, currencyScale = 1 }) {
  const { mean, std, clip } = bundle.normalization
  const z = [1]
  for (let j = 0; j < EXPECTED_FEATURES; j++) {
    const scaled = (features.values[j] - mean[j]) / std[j]
    z.push(Math.max(-clip, Math.min(clip, scaled)))
  }

  const base = bundle.sharedBase
  const gVal = dot(z, base.gainBeta)
  const cScale = base.duanSmear * Math.exp(dot(z, base.costGamma))
  const safeScale = Number.isFinite(currencyScale) && currencyScale > 0 ? currencyScale : 1
  const isPaired = evidenceTier === EVIDENCE_TIERS.PAIRED && pairedProfile !== null

  // Frozen shadow price (strictly independent of the live candidate pool -> strict IIA!)
  const lambdaUsd = (isPaired ? pairedProfile.lambdaUsd : bundle.zeroShot.lambdaUsd) / safeScale

  const scored = poolMeta.list.map(meta => {
    const baseCost = meta.repricingFactor * cScale * ((meta.baseUnitPrice / base.referenceUnitPriceUsd) ** base.fixedTau) * safeScale
    let deltaGain = 0
    let residCost = 0
    if (isPaired) {
      const res = pairedProfile.residuals[meta.canonicalId]
      deltaGain = dot(z, res.gainBeta)
      residCost = dot(z, res.costBeta) * safeScale
    }
    const expectedRepairCostUsd = Math.max(base.costFloorUsd * safeScale, baseCost + residCost)
    // Reference-independent absolute utility score (exact IIA invariant!)
    const absGainComponent = meta.theta * gVal + deltaGain
    const utilityScore = absGainComponent - lambdaUsd * expectedRepairCostUsd
    return {
      id: meta.id,
      canonicalId: meta.canonicalId,
      modelMetaSource: meta.metaSource,
      theta: meta.theta,
      absGainComponent,
      expectedRepairCostUsd,
      utilityScore,
    }
  })

  // Reference model for human-readable relative display ONLY (subtracting a constant never changes argmax or gaps)
  const orderMap = isPaired && Array.isArray(pairedProfile.modelOrder)
    ? new Map(pairedProfile.modelOrder.map((id, i) => [id, i]))
    : null

  let refEntry = scored[0]
  for (const s of scored) {
    if (orderMap) {
      if ((orderMap.get(s.canonicalId) ?? 999) < (orderMap.get(refEntry.canonicalId) ?? 999)) refEntry = s
    } else if (s.expectedRepairCostUsd < refEntry.expectedRepairCostUsd) {
      refEntry = s
    }
  }

  const byId = new Map()
  for (const s of scored) {
    const expectedSolveGain = s.absGainComponent - refEntry.absGainComponent
    const incrementalRepairCostUsd = s.expectedRepairCostUsd - refEntry.expectedRepairCostUsd
    const utility = s.utilityScore - refEntry.utilityScore
    byId.set(s.id, {
      applied: true,
      evidenceTier,
      bundleId: bundle.bundleId,
      featureSchema: bundle.featureSchema,
      reference: refEntry.id,
      expectedSolveGain: round(expectedSolveGain, 6),
      expectedRepairCostUsd: round(s.expectedRepairCostUsd, 6),
      incrementalRepairCostUsd: round(incrementalRepairCostUsd, 6),
      lambdaUsd: round(lambdaUsd, 6),
      utility: round(utility, 6),
      utilityScore: round(s.utilityScore, 6),
      modelMetaSource: s.modelMetaSource,
      reason: s.id === refEntry.id
        ? 'reference_candidate'
        : utility > 0 ? 'positive_incremental_utility' : 'negative_incremental_utility',
    })
  }

  return { byId, lambdaUsd: round(lambdaUsd, 6), reference: refEntry.id, orderMap }
}

/**
 * Main router entry point: evaluates eligibility, runs IIA-safe utility ranking,
 * reorders `ranking` in place without altering legacy total/score/cost fields.
 */
export function applyRepairUtility({
  mode,
  preset,
  pinned,
  profile,
  prompt,
  context,
  ranking,
  modelList,
  simulation,
  states,
  vnext,
  bundleOverride = null,
}) {
  const bundle = bundleOverride !== null ? validateRepairBundle(bundleOverride) : loadRepairBundle()
  const features = extractRepairFeatures(prompt, context)
  const elig = evaluateRepairEligibility({
    mode, preset, pinned, profile, prompt, context,
    ranking, modelList, simulation, states, vnext, bundle, features,
  })

  if (!elig.eligible) {
    return {
      applied: false,
      evidenceTier: elig.evidenceTier,
      reason: elig.reason,
      conflicts: elig.conflicts ?? null,
      summary: {
        applied: false,
        evidenceTier: elig.evidenceTier,
        reason: elig.reason,
        ...(elig.conflicts ? { conflicts: elig.conflicts } : {}),
      },
    }
  }

  const { byId, lambdaUsd, reference, orderMap } = scoreRepairCandidates({
    bundle,
    features,
    poolMeta: elig.poolMeta,
    evidenceTier: elig.evidenceTier,
    pairedProfile: elig.pairedProfile,
    currencyScale: vnext?.currencyScale ?? 1,
  })

  const origIndex = new Map(ranking.map((item, i) => [item.id, i]))
  for (const item of ranking) {
    const info = byId.get(item.id)
    item.repairUtility = info
    if (info.utility > 0) {
      item.reasons.push(`修复效用模型（${elig.evidenceTier}）：预期增量收益 ${(info.expectedSolveGain * 100).toFixed(1)}pp，预估整题费用 $${info.expectedRepairCostUsd.toFixed(2)}`)
    }
  }

  ranking.sort((a, b) => {
    const ua = byId.get(a.id).utilityScore
    const ub = byId.get(b.id).utilityScore
    if (Math.abs(ub - ua) > 1e-12) return ub - ua
    if (orderMap) {
      const oa = orderMap.get(elig.poolMeta.byId.get(a.id).canonicalId) ?? 999
      const ob = orderMap.get(elig.poolMeta.byId.get(b.id).canonicalId) ?? 999
      if (oa !== ob) return oa - ob
    }
    const ca = byId.get(a.id).expectedRepairCostUsd
    const cb = byId.get(b.id).expectedRepairCostUsd
    if (Math.abs(ca - cb) > 1e-12) return ca - cb
    return (origIndex.get(a.id) ?? 0) - (origIndex.get(b.id) ?? 0)
  })

  const winner = ranking[0]
  return {
    applied: true,
    evidenceTier: elig.evidenceTier,
    reason: elig.reason,
    summary: {
      applied: true,
      evidenceTier: elig.evidenceTier,
      bundleId: bundle.bundleId,
      contentSha256: bundle.contentSha256,
      featureSchema: bundle.featureSchema,
      profileId: elig.pairedProfile?.profileId ?? null,
      reference,
      lambdaUsd,
      winner: winner.id,
      winnerUtility: winner.repairUtility.utility,
    },
  }
}
