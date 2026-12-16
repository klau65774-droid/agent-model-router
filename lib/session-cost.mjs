// Calibrated offline agentic session cost forecast & budget-overrun risk engine (Direction 4).
// Uses the Dev-frozen B7 prompt-shape log-cost model (models/session-cost.v1.json) combined with
// Empirical-Bayes log-normal calibration from measured feedback logs (lib/calibration.mjs).
// Advisory by default: decouples cost-overrun risk from model ranking unless `vnext.budgetCostGuard === true`.
// Pure Node.js >= 18, zero external runtime dependencies, zero network calls.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { extractRepairFeatures, FEATURE_CODE_HASH, FEATURE_NAMES, FEATURE_SCHEMA } from './repair-features.mjs'
import { resolveRepairModelMeta } from './repair-model-meta.mjs'
import { isRepairIntent } from './task-profile.mjs'
import { evaluateCostCalibration } from './calibration.mjs'

const BUNDLE_URL = new URL('../models/session-cost.v1.json', import.meta.url)
const Z_P90 = 1.2815515655446004

let cachedBundle = null

const sha256Str = str => createHash('sha256').update(str, 'utf8').digest('hex')
const round = (v, d = 4) => (v === null || !Number.isFinite(v) ? null : Number(v.toFixed(d)))
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

/**
 * Standard normal CDF Phi(z) using Abramowitz & Stegun 7.1.26 (max |err| < 1.5e-7).
 */
export function normalCdf(z) {
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0
  if (z < -8) return 0
  if (z > 8) return 1
  const sign = z < 0 ? -1 : 1
  const x = Math.abs(z) / Math.SQRT2
  const t = 1 / (1 + 0.3275911 * x)
  const poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t
  const erfcApprox = poly * Math.exp(-x * x)
  return 0.5 * (1 + sign * (1 - erfcApprox))
}

function isFiniteVec(arr, len) {
  return Array.isArray(arr) && arr.length === len && arr.every(v => typeof v === 'number' && Number.isFinite(v))
}

export function validateSessionCostBundle(raw) {
  if (!raw || typeof raw !== 'object') return { valid: false, reason: 'invalid_object' }
  if (raw.schemaVersion !== 1) return { valid: false, reason: 'unsupported_schema_version' }
  if (raw.featureSchema !== FEATURE_SCHEMA) return { valid: false, reason: 'feature_schema_mismatch' }
  if (raw.featureCodeHash !== FEATURE_CODE_HASH) return { valid: false, reason: 'feature_code_hash_mismatch' }
  if (!Array.isArray(raw.featureNames) || raw.featureNames.length !== FEATURE_NAMES.length ||
      raw.featureNames.some((n, i) => n !== FEATURE_NAMES[i])) {
    return { valid: false, reason: 'feature_names_mismatch' }
  }
  const d = FEATURE_NAMES.length
  const norm = raw.normalization
  if (!norm || !isFiniteVec(norm.mean, d) || !isFiniteVec(norm.std, d) || norm.std.some(s => s <= 0) ||
      !Number.isFinite(norm.clip) || norm.clip <= 0) {
    return { valid: false, reason: 'invalid_normalization' }
  }
  const sm = raw.shapeModel
  if (!sm || !isFiniteVec(sm.costGamma, d + 1) ||
      !Number.isFinite(sm.fixedTau) || Math.abs(sm.fixedTau - 1 / 3) > 1e-9 ||
      !Number.isFinite(sm.referenceUnitPriceUsd) || sm.referenceUnitPriceUsd <= 0 ||
      !Number.isFinite(sm.shapeStd) || sm.shapeStd <= 0 ||
      !Number.isFinite(sm.costFloorUsd) || sm.costFloorUsd <= 0) {
    return { valid: false, reason: 'invalid_shape_model' }
  }
  const unc = raw.uncertainty
  if (!unc || ![unc.pairedLogStd, unc.sharedLogStd, unc.uncalibratedLogStd].every(v => Number.isFinite(v) && v > 0)) {
    return { valid: false, reason: 'invalid_uncertainty' }
  }
  const eb = raw.empiricalBayes
  if (!eb || !Number.isSafeInteger(eb.minSamples) || eb.minSamples < 1 || !Number.isFinite(eb.priorStrength) || eb.priorStrength <= 0) {
    return { valid: false, reason: 'invalid_empirical_bayes' }
  }
  if (typeof raw.contentSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(raw.contentSha256)) {
    return { valid: false, reason: 'missing_content_sha256' }
  }
  const copy = { ...raw }
  delete copy.contentSha256
  const computed = sha256Str(JSON.stringify(copy))
  if (computed !== raw.contentSha256) {
    return { valid: false, reason: 'content_sha256_mismatch' }
  }
  return { valid: true, bundle: { ...raw, valid: true } }
}

export function loadSessionCostBundle({ forceReload = false } = {}) {
  if (cachedBundle && !forceReload) return cachedBundle
  try {
    const parsed = JSON.parse(readFileSync(BUNDLE_URL, 'utf8'))
    const checked = validateSessionCostBundle(parsed)
    cachedBundle = checked.valid ? checked.bundle : { valid: false, reason: checked.reason }
  } catch {
    cachedBundle = { valid: false, reason: 'bundle_read_error' }
  }
  return cachedBundle
}

function resolveModelPricing(model, vnext) {
  const override = vnext?.repricingOverrides?.[model.id] ?? null
  const meta = resolveRepairModelMeta(model, override)
  if (meta.identifiable && Number.isFinite(meta.baseUnitPrice) && meta.baseUnitPrice > 0) {
    return {
      ok: true,
      canonicalId: meta.canonicalId,
      baseUnitPrice: meta.baseUnitPrice,
      repricingFactor: Number.isFinite(meta.repricingFactor) && meta.repricingFactor > 0 ? meta.repricingFactor : 1,
    }
  }
  const pIn = Number.isFinite(model.priceIn) ? model.priceIn : model.physics?.inputCostPer1M
  const pOut = Number.isFinite(model.priceOut) ? model.priceOut : model.physics?.outputCostPer1M
  if (Number.isFinite(pIn) && Number.isFinite(pOut) && pIn >= 0 && pOut >= 0 && (pIn > 0 || pOut > 0)) {
    return {
      ok: true,
      canonicalId: null,
      baseUnitPrice: Math.max(0.01, 0.6 * pIn + 0.4 * pOut),
      repricingFactor: 1,
    }
  }
  return { ok: false, canonicalId: null, baseUnitPrice: null, repricingFactor: 1 }
}

function matchPairedIntercept(bundle, model, canonicalId, effort, vnext) {
  if (!canonicalId || !Array.isArray(bundle.pairedProfiles)) return null
  const reqExecutor = vnext?.repairExecutor ?? null
  const reqBilling = vnext?.billingEnv ?? null
  for (const prof of bundle.pairedProfiles) {
    if (prof.effort && effort && prof.effort !== effort) continue
    if (reqExecutor && prof.executor && reqExecutor !== prof.executor) continue
    if (reqBilling && prof.billingEnv && reqBilling !== prof.billingEnv) continue
    if (prof.provider && model.provider && prof.provider !== model.provider) continue
    if (prof.apiProtocol && model.apiProtocol && prof.apiProtocol !== model.apiProtocol) continue
    if (prof.interceptResiduals && Object.hasOwn(prof.interceptResiduals, canonicalId)) {
      return { profileId: prof.profileId, residual: prof.interceptResiduals[canonicalId] }
    }
  }
  return null
}

function classifyRisk(overrunProbability, multiplier) {
  if (overrunProbability >= 0.50 || (multiplier >= 1.30 && overrunProbability >= 0.30)) return 'high'
  if (overrunProbability >= 0.20) return 'medium'
  return 'low'
}

/**
 * Compute B7 prompt-shape cost multiplier and calibrated log-normal session cost forecast
 * for every feasible candidate model on a repair/agentic coding prompt.
 */
export function forecastAgenticSessionCost({
  profile,
  prompt,
  context,
  ranking,
  modelList,
  calibration = null,
  limits = null,
  vnext = {},
  bundleOverride = null,
}) {
  if (vnext?.sessionCostForecast === false || vnext?.sessionCostForecast === 'off') {
    return { status: 'not_applicable', reason: 'explicitly_disabled' }
  }
  const bundle = bundleOverride ? (validateSessionCostBundle(bundleOverride).valid ? { ...bundleOverride, valid: true } : { valid: false, reason: 'bundle_unavailable' }) : loadSessionCostBundle()
  if (!bundle || !bundle.valid) {
    return { status: 'unavailable', reason: bundle?.reason ?? 'bundle_unavailable' }
  }
  if (!profile || profile.taskType?.value !== 'code') {
    return { status: 'not_applicable', reason: 'task_not_code' }
  }
  const goalText = context?.goal ?? String(prompt ?? '')
  if (!isRepairIntent(goalText)) {
    return { status: 'not_applicable', reason: 'not_repair_intent' }
  }
  if (!Array.isArray(ranking) || ranking.length === 0) {
    return { status: 'not_applicable', reason: 'no_candidates' }
  }

  const features = extractRepairFeatures(String(prompt ?? ''))
  if (!features.ok) {
    return { status: 'not_applicable', reason: features.reason }
  }

  const { mean, std, clip } = bundle.normalization
  const { costGamma, fixedTau, referenceUnitPriceUsd, shapeStd, costFloorUsd } = bundle.shapeModel
  const { pairedLogStd, sharedLogStd, uncalibratedLogStd } = bundle.uncertainty
  const minSamples = Number.isSafeInteger(vnext?.minCostCalibrationSamples) && vnext.minCostCalibrationSamples >= 1
    ? vnext.minCostCalibrationSamples : bundle.empiricalBayes.minSamples
  const priorStrength = Number.isFinite(vnext?.costPriorStrength) && vnext.costPriorStrength > 0
    ? vnext.costPriorStrength : bundle.empiricalBayes.priorStrength

  const z = features.values.map((v, j) => clamp((v - mean[j]) / std[j], -clip, clip))
  let deltaShape = 0
  for (let j = 0; j < z.length; j++) deltaShape += costGamma[j + 1] * z[j]
  const promptCostMultiplier = clamp(Math.exp(deltaShape), 0.25, 4.0)
  const promptCostPercentile = normalCdf(deltaShape / shapeStd)
  const promptComplexityTier = promptCostPercentile >= 0.75 ? 'elevated' : promptCostPercentile <= 0.25 ? 'lean' : 'normal'

  const currencyScale = Number.isFinite(vnext?.currencyScale) && vnext.currencyScale > 0 ? vnext.currencyScale : 1
  const budgetLimitUsd = Number.isFinite(limits?.maxSessionCostUsd) ? limits.maxSessionCostUsd : 0.15
  const byModelId = new Map((modelList ?? []).map(m => [m.id, m]))
  const effort = profile.effort?.value ?? null

  const byId = new Map()
  for (const item of ranking) {
    const model = byModelId.get(item.id)
    if (!model) {
      byId.set(item.id, { status: 'unavailable', reason: 'missing_model_record' })
      continue
    }
    const pricing = resolveModelPricing(model, vnext)
    const hasUnitScale = Math.abs(currencyScale - 1) <= 1e-9 && Math.abs(pricing.repricingFactor - 1) <= 1e-6

    let priorLogMean = null
    if (pricing.ok) {
      priorLogMean = costGamma[0] +
        fixedTau * Math.log(pricing.baseUnitPrice / referenceUnitPriceUsd) +
        Math.log(pricing.repricingFactor) +
        Math.log(currencyScale)
    }

    // Tier 1: Online Empirical-Bayes calibration from measured feedback.jsonl costUsd
    let calibrationTier = null
    let baseLogMean = null
    let logStd = null
    let feedbackSamples = 0
    let empiricalMeanUsd = null

    if (hasUnitScale && calibration?.costBuckets) {
      const fallbackPrior = priorLogMean ?? costGamma[0]
      const eb = evaluateCostCalibration(calibration, 'code', model.id, {
        priorLogMean: fallbackPrior,
        priorLogStd: sharedLogStd,
        minSamples,
        priorStrength,
      })
      feedbackSamples = eb.samples
      empiricalMeanUsd = eb.empiricalMeanUsd
      if (eb.calibrated) {
        calibrationTier = 'feedback_calibrated'
        baseLogMean = eb.logMean
        logStd = eb.logStd
      }
    }

    // Tier 2: Exact paired Dev profile prior (when uncalibrated by live feedback)
    if (!calibrationTier && pricing.ok) {
      const paired = hasUnitScale ? matchPairedIntercept(bundle, model, pricing.canonicalId, effort, vnext) : null
      if (paired) {
        calibrationTier = 'paired_prior'
        baseLogMean = priorLogMean + paired.residual
        logStd = pairedLogStd
      } else {
        // Tier 3: Zero-shot uncalibrated prior with honestly widened cross-family uncertainty
        calibrationTier = 'uncalibrated_prior'
        baseLogMean = priorLogMean
        logStd = uncalibratedLogStd
      }
    }

    if (!calibrationTier || !Number.isFinite(baseLogMean) || !Number.isFinite(logStd)) {
      byId.set(item.id, { status: 'unavailable', reason: 'missing_pricing_and_feedback' })
      continue
    }

    const mu = baseLogMean + deltaShape
    const floor = costFloorUsd * currencyScale
    const predictedP50Usd = Math.max(floor, Math.exp(mu))
    const predictedMeanUsd = Math.max(floor, Math.exp(mu + 0.5 * logStd * logStd))
    const predictedP90Usd = Math.max(floor, Math.exp(mu + Z_P90 * logStd))
    const overrunProbability = budgetLimitUsd <= 0
      ? 1
      : 1 - normalCdf((Math.log(Math.max(1e-9, budgetLimitUsd)) - mu) / logStd)
    const riskLevel = classifyRisk(overrunProbability, promptCostMultiplier)

    byId.set(item.id, {
      status: 'forecasted',
      calibrationTier,
      feedbackSamples,
      ...(empiricalMeanUsd !== null ? { empiricalMeanUsd } : {}),
      promptCostMultiplier: round(promptCostMultiplier, 4),
      promptCostPercentile: round(promptCostPercentile, 4),
      predictedP50Usd: round(predictedP50Usd, 4),
      predictedMeanUsd: round(predictedMeanUsd, 4),
      predictedP90Usd: round(predictedP90Usd, 4),
      logMean: round(mu, 6),
      logStd: round(logStd, 4),
      budgetLimitUsd: round(budgetLimitUsd, 4),
      overrunProbability: round(overrunProbability, 4),
      riskLevel,
    })
  }

  return {
    status: 'active',
    bundleId: bundle.bundleId,
    featureSchema: bundle.featureSchema,
    promptCostMultiplier: round(promptCostMultiplier, 4),
    promptCostPercentile: round(promptCostPercentile, 4),
    promptComplexityTier,
    deltaShape: round(deltaShape, 6),
    budgetLimitUsd: round(budgetLimitUsd, 4),
    byId,
  }
}

/**
 * Build the concise, privacy-safe top-level `budgetGuard` summary for the final selected model.
 */
export function summarizeBudgetGuard(forecast, ranking, { appliedGuard = false } = {}) {
  if (!forecast || forecast.status !== 'active' || !Array.isArray(ranking) || !ranking.length) {
    return null
  }
  const top = ranking[0]
  const topForecast = forecast.byId.get(top.id)
  if (!topForecast || topForecast.status !== 'forecasted') return null

  let lowerCostAlternative = null
  if (topForecast.riskLevel !== 'low') {
    for (const candidate of ranking.slice(1)) {
      const cf = forecast.byId.get(candidate.id)
      if (!cf || cf.status !== 'forecasted') continue
      if (cf.predictedMeanUsd < topForecast.predictedMeanUsd && cf.overrunProbability < topForecast.overrunProbability) {
        if (!lowerCostAlternative || cf.overrunProbability < lowerCostAlternative.overrunProbability ||
            (cf.overrunProbability === lowerCostAlternative.overrunProbability && cf.predictedMeanUsd < lowerCostAlternative.predictedMeanUsd)) {
          lowerCostAlternative = {
            model: candidate.id,
            tier: candidate.tier,
            predictedMeanUsd: cf.predictedMeanUsd,
            predictedP90Usd: cf.predictedP90Usd,
            overrunProbability: cf.overrunProbability,
            riskLevel: cf.riskLevel,
          }
        }
      }
    }
  }

  return {
    status: 'active',
    bundleId: forecast.bundleId,
    featureSchema: forecast.featureSchema,
    model: top.id,
    calibrationTier: topForecast.calibrationTier,
    feedbackSamples: topForecast.feedbackSamples,
    promptCostMultiplier: topForecast.promptCostMultiplier,
    promptCostPercentile: topForecast.promptCostPercentile,
    promptComplexityTier: forecast.promptComplexityTier,
    predictedP50Usd: topForecast.predictedP50Usd,
    predictedMeanUsd: topForecast.predictedMeanUsd,
    predictedP90Usd: topForecast.predictedP90Usd,
    budgetLimitUsd: topForecast.budgetLimitUsd,
    overrunProbability: topForecast.overrunProbability,
    riskLevel: topForecast.riskLevel,
    advisoryOnly: !appliedGuard,
    ...(lowerCostAlternative ? { lowerCostAlternative } : {}),
  }
}
