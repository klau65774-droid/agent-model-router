// Zero-dependency Empirical Bayes (Beta-Binomial) offline calibration from local feedback logs.

export const DEFAULT_MIN_SAMPLES = 20
export const DEFAULT_PRIOR_STRENGTH = 5
export const DEFAULT_MIN_COST_SAMPLES = 5
export const DEFAULT_COST_PRIOR_STRENGTH = 2
export const COST_CALIBRATION_FLOOR_USD = 0.01
export const COST_CALIBRATION_CEILING_USD = 1_000_000

// Temperature scales the classification confidence only. Never reinterpret it as execution success.
export function classificationConfidence(value, temperature = 1) {
  if (value === 0 || value === 1 || temperature === 1) return value
  return 1 / (1 + Math.exp(Math.log((1 - value) / value) / clamp(temperature, 0.7, 1.3)))
}

export function boundedPhysicsPenalty(requested, calibrationDelta = 0) {
  return Math.min(requested, Math.max(0, 12 + Math.min(0, calibrationDelta)))
}

function round(value, digits = 3) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

function validateHyperparams(minSamples, priorStrength) {
  if (!Number.isSafeInteger(minSamples) || minSamples < 1) {
    throw new TypeError('minSamples must be a positive integer')
  }
  if (typeof priorStrength !== 'number' || !Number.isFinite(priorStrength) || priorStrength <= 0) {
    throw new TypeError('priorStrength must be a positive finite number')
  }
}

/**
 * Build a calibration lookup table from a parsed feedback log (`readFeedbackLog`).
 * Includes non-shadow executions with known outcomes, optionally limited to a policy and matched recommendations.
 */
export function buildCalibration(log, {
  minSamples = DEFAULT_MIN_SAMPLES, priorStrength = DEFAULT_PRIOR_STRENGTH, policyVersion, matchedOnly = false,
} = {}) {
  validateHyperparams(minSamples, priorStrength)
  const buckets = new Map()
  const costBuckets = new Map()
  if (!log || !log.routes || !log.feedback) {
    return { buckets, costBuckets, minSamples, priorStrength, totalKnownExecutions: 0, totalCostExecutions: 0 }
  }
  let totalKnownExecutions = 0
  let totalCostExecutions = 0
  for (const [routeId, route] of log.routes) {
    if (route.mode === 'shadow' || (policyVersion !== undefined && route.policyVersion !== policyVersion)) continue
    const fb = log.feedback.get(routeId)
    const exec = fb?.execution
    if (!exec || !exec.actualModel) continue
    if (matchedOnly && route.recommendation?.model !== exec.actualModel) continue
    const key = `${route.taskType}::${exec.actualModel}`

    // Aggregate measured execution costs independently of outcome verdict (timeouts/unknowns still incur real spend)
    const costMetric = exec.metrics?.costUsd
    if (costMetric?.kind === 'measured' && typeof costMetric.value === 'number' &&
        Number.isFinite(costMetric.value) && costMetric.value > 0 && costMetric.value <= COST_CALIBRATION_CEILING_USD) {
      let cb = costBuckets.get(key)
      if (!cb) {
        cb = { taskType: route.taskType, model: exec.actualModel, samples: 0, logCostSum: 0, logCostSqSum: 0, usdSum: 0 }
        costBuckets.set(key, cb)
      }
      const logUsd = Math.log(Math.max(COST_CALIBRATION_FLOOR_USD, costMetric.value))
      cb.samples++
      cb.logCostSum += logUsd
      cb.logCostSqSum += logUsd * logUsd
      cb.usdSum += costMetric.value
      totalCostExecutions++
    }

    if (exec.outcome?.status === 'unknown') continue
    if (exec.outcome?.status !== 'success' && exec.outcome?.status !== 'failure') continue
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { taskType: route.taskType, model: exec.actualModel, samples: 0, successes: 0, retriesSum: 0, retriesCount: 0 }
      buckets.set(key, bucket)
    }
    bucket.samples++
    if (exec.outcome.status === 'success') bucket.successes++
    if (exec.metrics?.retries?.kind === 'measured' && Number.isSafeInteger(exec.metrics.retries.value) && exec.metrics.retries.value >= 0) {
      bucket.retriesSum += exec.metrics.retries.value
      bucket.retriesCount++
    }
    totalKnownExecutions++
  }
  return { buckets, costBuckets, minSamples, priorStrength, totalKnownExecutions, totalCostExecutions }
}

/**
 * Evaluate Empirical-Bayes log-normal cost posterior for a (taskType, model) pair.
 * Shrinks observed measured log-costs toward the prior log-mean and blends within-model variance
 * with finite-sample shrinkage uncertainty, bounded to keep predictive intervals well-behaved.
 */
export function evaluateCostCalibration(calibration, taskType, modelId, {
  priorLogMean,
  priorLogStd,
  minSamples = DEFAULT_MIN_COST_SAMPLES,
  priorStrength = DEFAULT_COST_PRIOR_STRENGTH,
} = {}) {
  if (!Number.isFinite(priorLogMean) || !Number.isFinite(priorLogStd) || priorLogStd <= 0) {
    throw new TypeError('priorLogMean and positive priorLogStd are required')
  }
  validateHyperparams(minSamples, priorStrength)
  const bucket = calibration?.costBuckets?.get(`${taskType}::${modelId}`)
  const n = bucket && Number.isSafeInteger(bucket.samples) ? bucket.samples : 0
  if (n < minSamples || !Number.isFinite(bucket.logCostSum) || !Number.isFinite(bucket.logCostSqSum)) {
    return {
      calibrated: false,
      samples: n,
      minSamples,
      logMean: priorLogMean,
      logStd: priorLogStd,
      empiricalMeanUsd: n > 0 && Number.isFinite(bucket?.usdSum) ? round(bucket.usdSum / n, 4) : null,
    }
  }
  const empMean = bucket.logCostSum / n
  const sumSqDev = Math.max(0, bucket.logCostSqSum - n * empMean * empMean)
  const empVar = n > 1 ? sumSqDev / (n - 1) : priorLogStd * priorLogStd
  const postMean = (priorStrength * priorLogMean + n * empMean) / (priorStrength + n)
  const shrunkVar = (priorStrength * priorLogStd * priorLogStd + (n - 1) * empVar) / (priorStrength + n - 1)
  const shrinkWeight = priorStrength / (priorStrength + n)
  const biasVar = 0.25 * shrinkWeight * shrinkWeight * (empMean - priorLogMean) ** 2
  const predVar = shrunkVar * (1 + 1 / (priorStrength + n)) + biasVar
  const postStd = clamp(Math.sqrt(Math.max(1e-6, predVar)), 0.25, 1.50)

  return {
    calibrated: true,
    samples: n,
    minSamples,
    logMean: postMean,
    logStd: postStd,
    empiricalLogMean: empMean,
    empiricalMeanUsd: Number.isFinite(bucket.usdSum) ? round(bucket.usdSum / n, 4) : null,
  }
}

/**
 * Evaluate Beta-Binomial posterior for a (taskType, model) pair given a heuristic quality score [0, 100].
 * Returns calibration status, posterior probability with 95% normal-approximation bounds, and bounded score adjustment.
 */
export function evaluateCalibration(calibration, taskType, modelId, heuristicQuality = 75) {
  if (!calibration || !calibration.buckets) {
    return {
      calibrated: false,
      scoreDelta: 0,
      successProbability: {
        value: null,
        status: 'uncalibrated',
        reason: calibration?.unavailable ? '校准输入不可用，使用启发式结果' : '缺少与任务及模型匹配的标注执行结果',
      },
    }
  }
  const minSamples = calibration.minSamples ?? DEFAULT_MIN_SAMPLES
  const priorStrength = calibration.priorStrength ?? DEFAULT_PRIOR_STRENGTH
  validateHyperparams(minSamples, priorStrength)

  const bucket = calibration.buckets.get(`${taskType}::${modelId}`)
  if (!bucket || !Number.isSafeInteger(bucket.samples) || bucket.samples <= 0) {
    return {
      calibrated: false,
      scoreDelta: 0,
      successProbability: {
        value: null,
        status: 'uncalibrated',
        samples: 0,
        minSamples,
        reason: '缺少与任务及模型匹配的标注执行结果',
      },
    }
  }
  if (!Number.isSafeInteger(bucket.successes) || bucket.successes < 0 || bucket.successes > bucket.samples) {
    throw new TypeError('Invalid calibration bucket counts')
  }
  if (bucket.samples < minSamples) {
    return {
      calibrated: false,
      scoreDelta: 0,
      successProbability: {
        value: null,
        status: 'insufficient_samples',
        samples: bucket.samples,
        minSamples,
        reason: `有效样本不足（${bucket.samples}/${minSamples}），回退启发式先验`,
      },
    }
  }
  // Map heuristic quality [0, 100] to conservative prior success rate [0.50, 0.95]
  const safeQuality = Number.isFinite(heuristicQuality) ? clamp(heuristicQuality, 0, 100) : 75
  const priorMean = clamp(0.5 + (safeQuality / 100) * 0.45, 0.5, 0.95)
  const totalMass = priorStrength + bucket.samples
  const posteriorMean = (priorStrength / totalMass) * priorMean + bucket.successes / totalMass
  const stdErr = Math.sqrt((posteriorMean * (1 - posteriorMean)) / (totalMass + 1))
  const lower95 = clamp(posteriorMean - 1.96 * stdErr, 0, 1)
  const upper95 = clamp(posteriorMean + 1.96 * stdErr, 0, 1)
  const { retriesCount, retriesSum } = bucket
  const avgRetries = Number.isSafeInteger(retriesCount) && retriesCount > 0 && retriesCount <= bucket.samples &&
    Number.isFinite(retriesSum) && retriesSum >= 0 && retriesSum / retriesCount <= Number.MAX_SAFE_INTEGER
    ? retriesSum / retriesCount : null
  // Bounded adjustment: reward higher-than-prior empirical success, penalize lower success & retries
  const rawDelta = (posteriorMean - priorMean) * 20 - Math.min(5, (avgRetries ?? 0) * 2)
  const scoreDelta = round(clamp(rawDelta, -12, 10), 2)

  return {
    calibrated: true,
    scoreDelta,
    avgRetries: avgRetries === null ? null : round(avgRetries, 2),
    successProbability: {
      value: round(posteriorMean, 3),
      lower95: round(lower95, 3),
      upper95: round(upper95, 3),
      intervalMethod: 'normal_approximation',
      scope: 'historical_observation',
      samples: bucket.samples,
      successes: bucket.successes,
      priorMean: round(priorMean, 3),
      status: 'calibrated',
      method: 'empirical_bayes_beta_binomial',
    },
  }
}
