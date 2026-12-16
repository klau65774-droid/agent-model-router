// Strict eligibility gating and 3-tier evidence classification for repair utility routing:
//   - paired_calibrated : exact paired endpoint, executor, effort & billing environment match
//   - zero_shot_prior   : identifiable, conflict-free candidate pool using frozen shared base only
//   - unavailable       : falls back cleanly to rules-v3.3.0 without ever disrupting safety/locks

import { isRepairIntent } from './task-profile.mjs'
import { resolveCandidatePoolMeta, resolveRepairModelMeta } from './repair-model-meta.mjs'

export const EVIDENCE_TIERS = Object.freeze({
  PAIRED: 'paired_calibrated',
  ZERO_SHOT: 'zero_shot_prior',
  UNAVAILABLE: 'unavailable',
})

function hasActiveCalibration(ranking) {
  return ranking.some(item => item.calibration === 'empirical_bayes' || (item.calibrationDelta ?? 0) !== 0)
}

function hasNonDefaultPhysics(vnext, simulation) {
  if (vnext && (
    vnext.maxTtftMs !== undefined ||
    vnext.maxSessionLatencyMs !== undefined ||
    vnext.maxSessionCostUsd !== undefined ||
    (vnext.maxPhysicsPenalty !== undefined && vnext.maxPhysicsPenalty !== 6)
  )) return true
  if (simulation?.candidates?.some(c => (c.contextOverflowRatio ?? 0) > 0)) return true
  return false
}

function hasAbnormalHealth(states, ranking) {
  if (!states) return false
  for (const item of ranking) {
    const st = states.get(item.id)
    if (!st) continue
    if (st.model?.state && st.model.state !== 'CLOSED') return true
    if (st.provider?.state && st.provider.state !== 'CLOSED') return true
  }
  return false
}

/**
 * Determine whether a routing request is eligible for repair-utility ranking and which
 * evidenceTier applies (`paired_calibrated`, `zero_shot_prior`, or `unavailable`).
 */
export function evaluateRepairEligibility({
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
  bundle,
  features,
}) {
  const deny = (reason, extra = {}) => ({
    eligible: false,
    evidenceTier: EVIDENCE_TIERS.UNAVAILABLE,
    reason,
    ...extra,
  })

  if (mode !== 'active') return deny('mode_not_active')
  if (preset !== 'balanced') return deny('preset_not_balanced')
  if (pinned) return deny('session_pinned')
  if (vnext?.repairUtility === false || vnext?.repairUtility === 'off') return deny('explicitly_disabled')
  if (!bundle || !bundle.valid) return deny('bundle_unavailable')
  if (!ranking || ranking.length < 2) return deny('fewer_than_two_candidates')

  if (profile.taskType?.value !== 'code') return deny('task_not_code')
  if (profile.effort?.value !== 'high') return deny('effort_not_high')
  if (profile.stakes !== 'low') return deny('stakes_not_low')
  if (profile.hold) return deny('hold_active')
  if (profile.needsLongContext) return deny('long_context_protected')

  const req = profile.requirements ?? {}
  if (Array.isArray(req.modalities) && req.modalities.length > 0) return deny('modality_protected')
  if (Array.isArray(req.tools) && req.tools.length > 0) return deny('explicit_tools_protected')
  if (req.maxEstimatedUsd !== null && req.maxEstimatedUsd !== undefined) return deny('hard_budget_protected')

  if (hasActiveCalibration(ranking)) return deny('calibration_active')
  if (hasNonDefaultPhysics(vnext, simulation)) return deny('physics_penalty_active')
  if (hasAbnormalHealth(states, ranking)) return deny('health_degraded')

  const goalText = context?.goal ?? String(prompt ?? '')
  if (!isRepairIntent(goalText)) return deny('not_repair_intent')

  if (!features || !features.ok) return deny(features?.reason ?? 'invalid_features')

  // Map feasible ranking items back to full model records
  const byModelId = new Map(modelList.map(m => [m.id, m]))
  const feasibleModels = ranking.map(item => byModelId.get(item.id)).filter(Boolean)
  if (feasibleModels.length !== ranking.length) return deny('missing_model_records')

  // Check if feasible candidate pool matches a verified paired profile in the bundle
  const pairedProfile = matchPairedProfile(bundle, feasibleModels, profile.effort.value, vnext)
  const pairedCanonicalIds = pairedProfile ? Object.keys(pairedProfile.residuals) : null

  const poolMeta = resolveCandidatePoolMeta(feasibleModels, {
    pairedIds: pairedCanonicalIds,
    repricingOverrides: vnext?.repricingOverrides ?? null,
  })
  if (!poolMeta.ok) {
    return deny(poolMeta.reason, { conflicts: poolMeta.conflicts })
  }

  // Re-verify paired profile match against resolved canonical IDs & protocols.
  // Locked behind explicit opt-in (`vnext.pairedRepair === true` or `vnext.repairUtility === 'paired'`)
  // after one-shot 4-pool blind verification rejected default activation of prompt-only solve-gain routing.
  const allowPaired = vnext?.pairedRepair === true || vnext?.repairUtility === 'paired' || vnext?.repairUtility === 'experimental'
  if (pairedProfile && vnext?.repairUtility !== 'zero_shot') {
    if (!allowPaired) {
      return deny('paired_repair_not_enabled', {
        candidateTier: EVIDENCE_TIERS.PAIRED,
        poolMeta,
      })
    }
    const nonUnitReprice = poolMeta.list.some(m => Math.abs(m.repricingFactor - 1) > 1e-6)
    if (!nonUnitReprice) {
      return {
        eligible: true,
        evidenceTier: EVIDENCE_TIERS.PAIRED,
        reason: 'matched_paired_profile',
        pairedProfile,
        poolMeta,
      }
    }
    // Non-uniform or live repricing invalidates historical paired cost residuals -> downgrade to zero-shot if permitted
  }

  // Zero-shot prior tier: requires explicit opt-in (`vnext.zeroShotRepair === true` or `vnext.repairUtility === 'zero_shot'`)
  // until cross-family blind evaluation formally authorizes default production activation.
  const allowZeroShot = vnext?.zeroShotRepair === true || vnext?.repairUtility === 'zero_shot'
  if (!allowZeroShot) {
    return deny('zero_shot_not_enabled', {
      candidateTier: EVIDENCE_TIERS.ZERO_SHOT,
      poolMeta,
    })
  }

  return {
    eligible: true,
    evidenceTier: EVIDENCE_TIERS.ZERO_SHOT,
    reason: 'zero_shot_prior_authorized',
    pairedProfile: null,
    poolMeta,
  }
}

function matchPairedProfile(bundle, feasibleModels, effort, vnext) {
  const profiles = bundle?.pairedProfiles
  if (!Array.isArray(profiles) || !profiles.length) return null

  // If host declares an explicit executor or billing env that conflicts with profile, reject match
  const reqExecutor = vnext?.repairExecutor ?? null
  const reqBilling = vnext?.billingEnv ?? null

  for (const prof of profiles) {
    if (prof.effort !== effort) continue
    if (reqExecutor && prof.executor && reqExecutor !== prof.executor) continue
    if (reqBilling && prof.billingEnv && reqBilling !== prof.billingEnv) continue

    const allowedKeys = new Set(Object.keys(prof.residuals))
    if (feasibleModels.length < 2 || feasibleModels.length > allowedKeys.size) continue

    // Every feasible candidate must be an exact member of the verified paired profile
    // (same canonical ID, provider, apiProtocol) and no unknown endpoint may be mixed in.
    let allMatched = true
    const matchedCanonicals = new Set()
    for (const m of feasibleModels) {
      const meta = resolveRepairModelMeta(m)
      if (!meta.identifiable || !allowedKeys.has(meta.canonicalId)) {
        allMatched = false
        break
      }
      if (prof.provider && m.provider && m.provider !== prof.provider) {
        allMatched = false
        break
      }
      if (prof.apiProtocol && m.apiProtocol && m.apiProtocol !== prof.apiProtocol) {
        allMatched = false
        break
      }
      if (matchedCanonicals.has(meta.canonicalId)) {
        allMatched = false
        break
      }
      matchedCanonicals.add(meta.canonicalId)
    }

    // Require exact full set match when profile specifies exactPoolOnly (default true)
    if (allMatched && (prof.exactPoolOnly === false || matchedCanonicals.size === allowedKeys.size)) {
      return prof
    }
  }
  return null
}
