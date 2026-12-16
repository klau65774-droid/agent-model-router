// Deterministic + Neural-hybrid 5-Dimension (Model x Effort) joint recommendation engine.
// Evaluates every live/local candidate explicitly across the 5 Core Dimensions:
//   1. specs             (基础规格)
//   2. intelligence      (智能能力)
//   3. performance       (推理性能)
//   4. economics         (成本经济性)
//   5. safetyReliability (安全与可靠性)
// Integrates the A100-trained 5-Pillar Cross-Attention neural decision scorer with hard safety & diversity invariants.

import { analyze } from './task-profile.mjs'
import { clamp, CORE_DIMENSIONS, PREF_FEATURE_NAMES } from './aa-merger.mjs'

const TASK_AXIS_WEIGHTS = {
  code:       { intel: 0.18, coding: 0.40, agentic: 0.24, reasoning: 0.14, writing: 0.02, chinese: 0.02 },
  math:       { intel: 0.20, coding: 0.08, agentic: 0.07, reasoning: 0.58, writing: 0.04, chinese: 0.03 },
  reasoning:  { intel: 0.28, coding: 0.12, agentic: 0.15, reasoning: 0.37, writing: 0.05, chinese: 0.03 },
  chinese:    { intel: 0.15, coding: 0.04, agentic: 0.06, reasoning: 0.10, writing: 0.25, chinese: 0.40 },
  writing:    { intel: 0.18, coding: 0.03, agentic: 0.05, reasoning: 0.10, writing: 0.46, chinese: 0.18 },
  extract:    { intel: 0.24, coding: 0.18, agentic: 0.20, reasoning: 0.18, writing: 0.10, chinese: 0.10 },
  knowledge:  { intel: 0.35, coding: 0.06, agentic: 0.09, reasoning: 0.24, writing: 0.16, chinese: 0.10 },
  multimodal: { intel: 0.28, coding: 0.14, agentic: 0.18, reasoning: 0.22, writing: 0.10, chinese: 0.08 },
}

// 5-dimension baseline preference presets (weights sum to 1.0)
const PRESET_PREFS = {
  quality:  { wSpecs: 0.08, wIntelligence: 0.58, wPerformance: 0.08, wEconomics: 0.06, wSafety: 0.20, safetyFloor: 0.72 },
  balanced: { wSpecs: 0.10, wIntelligence: 0.38, wPerformance: 0.16, wEconomics: 0.22, wSafety: 0.14, safetyFloor: 0.55 },
  budget:   { wSpecs: 0.08, wIntelligence: 0.24, wPerformance: 0.12, wEconomics: 0.46, wSafety: 0.10, safetyFloor: 0.42 },
  speed:    { wSpecs: 0.08, wIntelligence: 0.26, wPerformance: 0.44, wEconomics: 0.12, wSafety: 0.10, safetyFloor: 0.45 },
  safety:   { wSpecs: 0.10, wIntelligence: 0.38, wPerformance: 0.08, wEconomics: 0.08, wSafety: 0.36, safetyFloor: 0.74 },
}

function normalize5Weights(w) {
  const sum = w.wSpecs + w.wIntelligence + w.wPerformance + w.wEconomics + w.wSafety
  if (!Number.isFinite(sum) || sum <= 0) return { ...PRESET_PREFS.balanced }
  return {
    wSpecs: Number((w.wSpecs / sum).toFixed(4)),
    wIntelligence: Number((w.wIntelligence / sum).toFixed(4)),
    wPerformance: Number((w.wPerformance / sum).toFixed(4)),
    wEconomics: Number((w.wEconomics / sum).toFixed(4)),
    wSafety: Number((w.wSafety / sum).toFixed(4)),
  }
}

/**
 * Extract 5-dimension preferences & hard constraints directly from bilingual prompts and explicit options.
 */
export function extractPromptPreferences(prompt = '', explicitPrefs = {}) {
  const text = String(prompt || '')
  const lower = text.toLowerCase()

  const explicitPreset = explicitPrefs.preset && PRESET_PREFS[explicitPrefs.preset]
    ? explicitPrefs.preset
    : null

  let inferredPreset = explicitPreset || 'balanced'
  const signals = []

  const wantsCheap = /(?:便宜|省钱|低成本|预算紧|性价比|经济|省\s*token|budget|cheap|lowest\s+cost|cost[- ]?effective|economical)/i.test(text)
  const wantsFast = /(?:要快|越快越好|低延迟|极速|响应快|秒回|高吞吐|realtime|real[- ]?time|fast|low[- ]?latency|quick|speed|ttft)/i.test(text)
  const wantsBest = /(?:最强|极致|高质量|最高质量|不差钱|不计成本|深度思考|flagship|highest\s+quality|best\s+possible|sota|no\s+compromise)/i.test(text)
  const wantsSafety = /(?:安全|可靠|稳妥|低幻觉|别降智|不要降智|不能出错|别出错|严格|生产环境|合规|production|mission[- ]critical|zero[- ]bug|low[- ]hallucination|reliable|safe)/i.test(text)
  const wantsLongCtx = /(?:200k|1m|超长上下文|长上下文|整仓|百万\s*token|whole\s+repo|long\s+context)/i.test(text)
  const preferCn = /(?:国产|国内|中文优先|国内可用|免代理|china|chinese\s+model|domestic)/i.test(text)
  const requireOpenWeights = /(?:开源|私有化部署|本地部署|open[- ]?weights?|open[- ]?source|self[- ]?host)/i.test(text)
  const needVision = /(?:看图|截图|图片|图像|折线图|财报图|多模态|ocr|screenshot|image|vision|diagram|chart|visual)/i.test(lower)
  const needVideo = /(?:看视频|视频分析|video\s+understanding|analyze\s+video)/i.test(lower)

  if (!explicitPreset) {
    if (wantsSafety && !wantsCheap && !wantsFast) {
      inferredPreset = 'safety'
      signals.push('safety_reliability_intent')
    } else if (wantsBest && !wantsCheap) {
      inferredPreset = 'quality'
      signals.push('intelligence_intent')
    } else if (wantsCheap && !wantsBest) {
      inferredPreset = 'budget'
      signals.push('economics_intent')
    } else if (wantsFast && !wantsBest && !wantsCheap) {
      inferredPreset = 'speed'
      signals.push('performance_intent')
    }
  }

  let { wSpecs, wIntelligence, wPerformance, wEconomics, wSafety, safetyFloor } = { ...PRESET_PREFS[inferredPreset] }

  // Compound trade-offs across the 5 dimensions
  if (wantsCheap && (wantsBest || wantsSafety)) {
    wSpecs = 0.08; wIntelligence = 0.40; wPerformance = 0.08; wEconomics = 0.26; wSafety = 0.18
    safetyFloor = Math.max(safetyFloor, 0.64)
    signals.push('economics_with_safety_floor')
  }
  if (wantsFast && (wantsBest || wantsSafety)) {
    wSpecs = 0.08; wIntelligence = 0.38; wPerformance = 0.30; wEconomics = 0.06; wSafety = 0.18
    safetyFloor = Math.max(safetyFloor, 0.66)
    signals.push('performance_with_safety_floor')
  }
  if (wantsLongCtx || needVision || requireOpenWeights) {
    wSpecs = Math.max(wSpecs, 0.18)
    signals.push('specs_priority_boost')
  }
  if (wantsSafety) {
    wSafety = Math.max(wSafety, 0.24)
    safetyFloor = Math.max(safetyFloor, 0.65)
    signals.push('safety_floor_raised')
  }

  // Override with explicit 5-dimension weights or 1..5 AA-style sliders
  const normalizeSlider = (v) => {
    if (v === undefined || v === null || v === '') return null
    const n = Number(v)
    if (!Number.isFinite(n) || n < 0) return null
    return n > 1 ? clamp(n / 5, 0, 1) : clamp(n, 0, 1)
  }

  const exSpecs = normalizeSlider(explicitPrefs.specs ?? explicitPrefs.wSpecs)
  const exIntel = normalizeSlider(explicitPrefs.intelligence ?? explicitPrefs.quality ?? explicitPrefs.wIntelligence ?? explicitPrefs.wQuality)
  const exPerf = normalizeSlider(explicitPrefs.performance ?? explicitPrefs.speed ?? explicitPrefs.wPerformance ?? explicitPrefs.wSpeed)
  const exEcon = normalizeSlider(explicitPrefs.economics ?? explicitPrefs.cost ?? explicitPrefs.wEconomics ?? explicitPrefs.wCost)
  const exSafety = normalizeSlider(explicitPrefs.safety ?? explicitPrefs.safetyReliability ?? explicitPrefs.wSafety)

  if (exSpecs !== null || exIntel !== null || exPerf !== null || exEcon !== null || exSafety !== null) {
    wSpecs = exSpecs ?? wSpecs
    wIntelligence = exIntel ?? wIntelligence
    wPerformance = exPerf ?? wPerformance
    wEconomics = exEcon ?? wEconomics
    wSafety = exSafety ?? wSafety
  }

  const norm = normalize5Weights({ wSpecs, wIntelligence, wPerformance, wEconomics, wSafety })

  if (explicitPrefs.safetyFloor !== undefined && Number.isFinite(Number(explicitPrefs.safetyFloor))) {
    safetyFloor = clamp(Number(explicitPrefs.safetyFloor), 0.15, 0.92)
  }

  const minContextK = explicitPrefs.minContextK !== undefined && Number.isFinite(Number(explicitPrefs.minContextK))
    ? Number(explicitPrefs.minContextK)
    : wantsLongCtx ? 200 : 0

  const maxPriceOut = explicitPrefs.maxPriceOut !== undefined && Number.isFinite(Number(explicitPrefs.maxPriceOut))
    ? Number(explicitPrefs.maxPriceOut)
    : null

  const providers = Array.isArray(explicitPrefs.providers) && explicitPrefs.providers.length
    ? explicitPrefs.providers.map(p => String(p).toLowerCase().trim()).filter(Boolean)
    : null

  const region = explicitPrefs.region || (preferCn ? 'cn' : null)

  return {
    preset: inferredPreset,
    ...norm,
    // Backward-compatible aliases
    wQuality: norm.wIntelligence,
    wCost: norm.wEconomics,
    wSpeed: norm.wPerformance,
    safetyFloor: Number(safetyFloor.toFixed(4)),
    needVision: Boolean(explicitPrefs.needVision ?? needVision),
    needVideo: Boolean(explicitPrefs.needVideo ?? needVideo),
    preferCn: Boolean(region === 'cn'),
    region,
    openWeightsOnly: Boolean(explicitPrefs.openWeightsOnly ?? requireOpenWeights),
    providers,
    minContextK,
    maxPriceOut,
    signals,
  }
}

/**
 * Build the canonical 8-dimensional preference vector aligned with the 5 core pillars.
 */
export function buildPreferenceVector(prefs) {
  return [
    clamp(prefs.wSpecs ?? 0.10, 0, 1),
    clamp(prefs.wIntelligence ?? 0.38, 0, 1),
    clamp(prefs.wPerformance ?? 0.16, 0, 1),
    clamp(prefs.wEconomics ?? 0.22, 0, 1),
    clamp(prefs.wSafety ?? 0.14, 0, 1),
    clamp(prefs.safetyFloor ?? 0.55, 0, 1),
    prefs.needVision ? 1.0 : 0.0,
    prefs.preferCn ? 1.0 : 0.0,
  ].map(x => Number(x.toFixed(6)))
}

function scoreSpecsDimension(cand, prefs) {
  const m = cand.metrics
  const ctxScore = clamp(Math.log10(Math.max(8, m.contextK ?? 128)) / Math.log10(1024), 0.2, 1.0)
  const modScore = (cand.modalities?.image ? 0.55 : 0.15) + (cand.modalities?.video ? 0.30 : 0) + (cand.modalities?.audio ? 0.15 : 0)
  const openBonus = cand.openWeights ? (prefs.openWeightsOnly ? 1.0 : 0.65) : 0.45
  const regionBonus = prefs.preferCn ? (cand.region === 'cn' ? 1.0 : 0.35) : 0.70
  return clamp(0.45 * ctxScore + 0.25 * clamp(modScore, 0, 1) + 0.15 * openBonus + 0.15 * regionBonus, 0, 1)
}

function scoreIntelligenceDimension(cand, profile) {
  const m = cand.metrics
  const primary = TASK_AXIS_WEIGHTS[profile.taskType.value] || TASK_AXIS_WEIGHTS.knowledge
  const scoreFor = (w) =>
    w.intel * m.intelligenceNorm +
    w.coding * m.codingNorm +
    w.agentic * m.agenticNorm +
    w.reasoning * m.reasoningNorm +
    w.writing * m.writingNorm +
    w.chinese * m.chineseNorm

  let q = scoreFor(primary)
  if (profile.secondaryTask && TASK_AXIS_WEIGHTS[profile.secondaryTask]) {
    q = 0.78 * q + 0.22 * scoreFor(TASK_AXIS_WEIGHTS[profile.secondaryTask])
  }
  return clamp(q, 0, 1)
}

function scoreSafetyDimension(cand) {
  const m = cand.metrics
  const tierFactor = cand.tier === 'flagship' ? 0.95 : cand.tier === 'balanced' ? 0.75 : 0.50
  return clamp(
    0.35 * (m.reliabilityNorm ?? 0.72) +
    0.25 * (m.consistencyNorm ?? 0.72) +
    0.20 * (m.safetyHeadroomNorm ?? 0.72) +
    0.10 * (m.freshnessNorm ?? 0.65) +
    0.10 * tierFactor,
    0,
    1
  )
}

function effortAlignmentBonus(candEffort, targetEffort, safetyCritical) {
  const order = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 }
  const c = order[candEffort] ?? 1
  const t = order[targetEffort] ?? 1
  const diff = c - t
  if (diff === 0) return 0.025
  if (diff === 1) return 0.012
  if (diff === -1) return safetyCritical ? -0.045 : -0.025
  if (diff < -1) return safetyCritical ? -0.10 : -0.07
  return -0.015
}

/**
 * Apply hard feasibility constraints + quality & safety floor.
 */
export function filterCandidates(candidates, profile, prefs) {
  const excluded = []
  const hardFiltered = []

  const effectiveFloor = Math.max(
    prefs.safetyFloor,
    profile.impact?.value === 'high' ? 0.62 : 0,
    profile.complexity?.value >= 75 ? 0.60 : 0,
  )

  for (const cand of candidates) {
    const reasons = []
    if (prefs.needVision && !cand.modalities?.image) reasons.push('missing_vision')
    if (prefs.needVideo && !cand.modalities?.video) reasons.push('missing_video')
    if (prefs.openWeightsOnly && !cand.openWeights) reasons.push('not_open_weights')
    if (prefs.region && cand.region !== prefs.region) reasons.push(`region_mismatch:${cand.region}`)
    if (prefs.providers && !prefs.providers.includes(cand.provider)) reasons.push(`provider_excluded:${cand.provider}`)
    if (prefs.minContextK > 0 && (cand.metrics?.contextK ?? 0) < prefs.minContextK) reasons.push(`context_too_small:${cand.metrics?.contextK}`)
    if (prefs.maxPriceOut !== null && (cand.metrics?.priceOut ?? Infinity) > prefs.maxPriceOut) reasons.push(`price_exceeds_cap:${cand.metrics?.priceOut}`)

    if (reasons.length) {
      excluded.push({ candidateId: cand.candidateId, reasons })
    } else {
      hardFiltered.push(cand)
    }
  }

  const safetyCritical = prefs.preset === 'safety' || prefs.wSafety >= 0.24 || profile.impact?.value === 'high'
  const safetyDimensionFloor = safetyCritical ? clamp(Math.max(0.80, prefs.safetyFloor), 0.72, 0.92) : null
  const safetyScores = new Map()
  const floorScoreMap = new Map()
  for (const c of hardFiltered) {
    const intel = scoreIntelligenceDimension(c, profile)
    const safe = scoreSafetyDimension(c)
    safetyScores.set(c, safe)
    // Combined intelligence + reliability floor prevents ultra-weak or high-hallucination models on serious tasks
    floorScoreMap.set(c.candidateId, 0.70 * intel + 0.30 * safe)
  }
  const floorPassed = hardFiltered.filter(c => floorScoreMap.get(c.candidateId) >= effectiveFloor)
  let relaxedFloor = false
  let eligible = floorPassed
  if (!eligible.length && hardFiltered.length) {
    relaxedFloor = true
    const sortedByFloor = [...hardFiltered].sort((a, b) => floorScoreMap.get(b.candidateId) - floorScoreMap.get(a.candidateId))
    eligible = sortedByFloor.slice(0, Math.max(1, Math.ceil(sortedByFloor.length * 0.5)))
  }

  let relaxedSafetyDimensionFloor = false
  if (safetyCritical && eligible.length) {
    const safe = eligible.filter(c => safetyScores.get(c) >= safetyDimensionFloor)
    if (safe.length) {
      eligible = safe
    } else {
      relaxedSafetyDimensionFloor = true
      eligible = eligible.sort((a, b) => safetyScores.get(b) - safetyScores.get(a))
        .slice(0, Math.ceil(eligible.length / 2))
    }
  }

  return {
    eligible, excluded, effectiveFloor: Number(effectiveFloor.toFixed(4)), relaxedFloor,
    safetyDimensionFloor, relaxedSafetyDimensionFloor,
  }
}

// Keep the unrounded deterministic scores independent of neural inference and display precision.
export function scoreDeterministic5Dim(eligible, profile, prefs, safetyCritical) {
  const targetEffort = safetyCritical && ['low', 'medium'].includes(profile.effort.value)
    ? 'high' : profile.effort.value
  const costs = eligible.map(c => Math.log10(Math.max(0.01, c.metrics.effectiveTaskCost) + 0.05))
  const times = eligible.map(c => Math.log10(Math.max(0.5, c.metrics.timePerTaskSeconds) + 1))
  const tpsLogs = eligible.map(c => Math.log10(Math.max(1, c.metrics.speedTps ?? 60) + 1))
  const minCost = Math.min(...costs)
  const maxCost = Math.max(...costs)
  const minTime = Math.min(...times)
  const maxTime = Math.max(...times)
  const minTps = Math.min(...tpsLogs)
  const maxTps = Math.max(...tpsLogs)
  const costSpan = Math.max(0.15, maxCost - minCost)
  const timeSpan = Math.max(0.15, maxTime - minTime)
  const tpsSpan = Math.max(0.15, maxTps - minTps)

  return eligible.map((cand, idx) => {
    const specsScore = scoreSpecsDimension(cand, prefs)
    const intelScore = scoreIntelligenceDimension(cand, profile)
    const timeEfficiency = clamp(1 - (times[idx] - minTime) / timeSpan, 0, 1)
    const tpsEfficiency = clamp((tpsLogs[idx] - minTps) / tpsSpan, 0, 1)
    const perfScore = clamp(0.65 * timeEfficiency + 0.35 * tpsEfficiency, 0, 1)
    const econScore = clamp(1 - (costs[idx] - minCost) / costSpan, 0, 1)
    const safetyScore = scoreSafetyDimension(cand)

    const effortBonus = effortAlignmentBonus(cand.effort, targetEffort, safetyCritical)
    const detScore = clamp(
      prefs.wSpecs * specsScore +
      prefs.wIntelligence * intelScore +
      prefs.wPerformance * perfScore +
      prefs.wEconomics * econScore +
      prefs.wSafety * safetyScore +
      effortBonus,
      0,
      1.2
    )

    return { specsScore, intelScore, perfScore, econScore, safetyScore, detScore }
  })
}

/**
 * Rank merged `(Model x Effort)` candidates across the 5 Core Dimensions,
 * blending optional A100-trained 5-Pillar Cross-Attention neural scores under hard safety invariants.
 */
export async function recommendJoint({
  prompt = '',
  candidates = [],
  preferences = {},
  topK = 5,
  maxPerFamily = 1,
  neuralScorer = null,
  neuralWeight = undefined,
  suppliedContext = undefined,
} = {}) {
  const profile = analyze(prompt, suppliedContext, { applyRadar: false })
  const prefs = extractPromptPreferences(prompt, preferences)
  const prefVector = buildPreferenceVector(prefs)

  const {
    eligible, excluded, effectiveFloor, relaxedFloor, safetyDimensionFloor, relaxedSafetyDimensionFloor,
  } = filterCandidates(candidates, profile, prefs)
  const safetyFloor = {
    applied: effectiveFloor, relaxed: relaxedFloor, holdTriggered: profile.impact?.value === 'high',
    safetyDimensionFloor, relaxedSafetyDimensionFloor,
  }
  if (!eligible.length) {
    return {
      ok: false,
      engine: 'deterministic-5dim',
      coreDimensions: CORE_DIMENSIONS,
      error: 'No candidate models satisfied the requested hard constraints',
      profile: summarizeProfile(profile),
      preferences: prefs,
      prefVector,
      prefSchema: PREF_FEATURE_NAMES,
      safetyFloor,
      recommendations: [],
      excludedCount: excluded.length,
      excludedSample: excluded.slice(0, 10),
    }
  }

  const safetyCritical = safetyDimensionFloor !== null
  const deterministic = scoreDeterministic5Dim(eligible, profile, prefs, safetyCritical)
  let neuralResult = null
  let neuralFallbackReason = null
  if (typeof neuralScorer === 'function') {
    try {
      const res = await neuralScorer({
        prompt,
        prefVector,
        candidates: eligible.map(c => ({
          candidateId: c.candidateId,
          features: c.features,
        })),
      })
      if (res && res.ok && Array.isArray(res.scores) && res.scores.length === eligible.length) {
        neuralResult = res
      } else {
        neuralFallbackReason = res?.error || 'neural_scorer_invalid_response'
      }
    } catch (err) {
      neuralFallbackReason = err?.message || 'neural_scorer_failed'
    }
  }

  let neuralMin = 0
  let neuralSpan = 1
  let neuralCeiling = Infinity
  if (neuralResult) {
    const raw = neuralResult.scores.map(Number)
    neuralMin = Math.min(...raw)
    const neuralMax = Math.max(...raw)
    neuralSpan = Math.max(1e-6, neuralMax - neuralMin)
    // A cost prior can still put medium above high after Flash is filtered out.
    // Give low/medium no neural advantage over the strongest high-or-higher score.
    if (safetyCritical) {
      const aligned = raw.filter((_, i) => ['high', 'xhigh', 'max'].includes(eligible[i].effort))
      if (aligned.length) neuralCeiling = Math.max(...aligned)
    }
  }

  const requestedWeight = neuralResult ? clamp(Number(neuralWeight ?? 0.65), 0, 1) : 0
  const effNeuralWeight = safetyCritical ? Math.min(requestedWeight, 0.40) : requestedWeight
  const scored = eligible.map((cand, idx) => {
    const { specsScore, intelScore, perfScore, econScore, safetyScore, detScore } = deterministic[idx]
    const rawNeural = neuralResult ? Number(neuralResult.scores[idx]) : null
    const neuralNorm = neuralResult ? clamp((Math.min(rawNeural, neuralCeiling) - neuralMin) / neuralSpan, 0, 1) : null
    const solveProb = neuralResult && Array.isArray(neuralResult.solveProbs)
      ? clamp(Number(neuralResult.solveProbs[idx]), 0, 1)
      : null

    const finalScore = neuralResult
      ? (effNeuralWeight * neuralNorm + (1 - effNeuralWeight) * detScore)
      : detScore

    return {
      cand,
      scores: {
        final: Number((finalScore * 100).toFixed(2)),
        deterministic: Number((detScore * 100).toFixed(2)),
        dimensions: {
          specs: Number((specsScore * 100).toFixed(2)),
          intelligence: Number((intelScore * 100).toFixed(2)),
          performance: Number((perfScore * 100).toFixed(2)),
          economics: Number((econScore * 100).toFixed(2)),
          safetyReliability: Number((safetyScore * 100).toFixed(2)),
        },
        neuralNormalized: neuralNorm !== null ? Number((neuralNorm * 100).toFixed(2)) : null,
        neuralRaw: rawNeural !== null ? Number(rawNeural.toFixed(4)) : null,
        predictedSolveProb: solveProb !== null ? Number(solveProb.toFixed(4)) : null,
      },
    }
  })

  scored.sort((a, b) =>
    b.scores.final - a.scores.final ||
    b.scores.dimensions.intelligence - a.scores.dimensions.intelligence ||
    b.scores.dimensions.safetyReliability - a.scores.dimensions.safetyReliability ||
    a.cand.metrics.effectiveTaskCost - b.cand.metrics.effectiveTaskCost ||
    a.cand.candidateId.localeCompare(b.cand.candidateId)
  )

  const capPerFamily = Math.max(1, Math.floor(Number(maxPerFamily) || 1))
  const limitK = clamp(Math.floor(Number(topK) || 5), 1, 50)
  const familyCounts = new Map()
  const selected = []
  const dedupedOut = []

  for (const item of scored) {
    const fam = item.cand.family || item.cand.baseModelId
    const used = familyCounts.get(fam) || 0
    if (used < capPerFamily) {
      familyCounts.set(fam, used + 1)
      selected.push(item)
      if (selected.length >= limitK) break
    } else {
      dedupedOut.push(item.cand.candidateId)
    }
  }

  if (selected.length < limitK && dedupedOut.length) {
    const selectedIds = new Set(selected.map(s => s.cand.candidateId))
    for (const item of scored) {
      if (selectedIds.has(item.cand.candidateId)) continue
      selected.push(item)
      selectedIds.add(item.cand.candidateId)
      if (selected.length >= limitK) break
    }
  }

  return {
    ok: true,
    engine: neuralResult ? 'hybrid-5dim-cross-attention' : 'deterministic-5dim',
    coreDimensions: CORE_DIMENSIONS,
    neuralStatus: neuralResult
      ? {
          active: true,
          modelVersion: neuralResult.modelVersion || 'router-5dim-cross-attn-v1',
          latencyMs: neuralResult.latencyMs ?? null,
          blendWeight: effNeuralWeight,
          safetyBlendCapped: effNeuralWeight < requestedWeight,
          predictedTask: neuralResult.predictedTask ?? null,
          predictedEffort: neuralResult.predictedEffort ?? null,
          learnedDimensionGates: neuralResult.dimensionGates ?? null,
        }
      : {
          active: false,
          reason: neuralFallbackReason || (neuralScorer ? 'unavailable' : 'not_configured'),
        },
    profile: summarizeProfile(profile),
    preferences: prefs,
    prefVector,
    prefSchema: PREF_FEATURE_NAMES,
    safetyFloor,
    poolStats: {
      totalCandidates: candidates.length,
      eligibleCandidates: eligible.length,
      excludedCandidates: excluded.length,
      dedupedVariants: dedupedOut.length,
      maxPerFamily: capPerFamily,
    },
    recommendations: selected.map((item, idx) => ({
      rank: idx + 1,
      candidateId: item.cand.candidateId,
      modelId: item.cand.baseModelId,
      apiModel: item.cand.apiModel,
      ...(item.cand.clientModelId ? { clientModelId: item.cand.clientModelId } : {}),
      name: item.cand.name,
      family: item.cand.family,
      provider: item.cand.provider,
      region: item.cand.region,
      tier: item.cand.tier,
      effort: item.cand.effort,
      isReasoningModel: Boolean(item.cand.isReasoningModel),
      source: item.cand.source,
      dimensions: item.cand.dimensions,
      scores: item.scores,
      reason: buildRecommendationReason(item, profile, prefs, Boolean(neuralResult)),
    })),
  }
}

function summarizeProfile(profile) {
  return {
    taskType: profile.taskType?.value ?? 'knowledge',
    secondaryTask: profile.secondaryTask ?? null,
    complexity: profile.complexity?.value ?? 50,
    impact: profile.impact?.value ?? 'normal',
    recommendedEffort: profile.effort?.value ?? 'medium',
  }
}

function buildRecommendationReason(item, profile, prefs, hasNeural) {
  const c = item.cand
  const d = item.scores.dimensions
  const parts = [
    `${c.effort} 档`,
    `规格 ${d.specs}`,
    `智能 ${d.intelligence}`,
    `性能 ${d.performance} (${c.metrics.timePerTaskSeconds.toFixed(1)}s)`,
    `经济性 ${d.economics} (costIdx ${c.metrics.effectiveTaskCost.toFixed(2)})`,
    `安全可靠 ${d.safetyReliability}`,
  ]
  if (hasNeural && item.scores.predictedSolveProb !== null) {
    parts.push(`神经预测胜率 ${(item.scores.predictedSolveProb * 100).toFixed(1)}%`)
  }
  if (c.hasLiveAA) parts.push('AA 实时')
  if (prefs.needVision && c.modalities.image) parts.push('视觉')
  if (profile.impact?.value === 'high') parts.push('高影响安全兜底')
  return parts.join(' ｜ ')
}
