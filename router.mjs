#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isObject } from './lib/context.mjs'
import { analyze } from './lib/task-profile.mjs'
import { feedbackLogPath, readFeedbackLog, recordFeedback, recordRoute, rotateFeedbackLog } from './lib/feedback.mjs'
import { buildCalibration, DEFAULT_MIN_SAMPLES, evaluateCalibration } from './lib/calibration.mjs'
import { executionSummary } from './eval/evaluate.mjs'

export { analyze }
export const POLICY_VERSION = 'rules-v3.2.0'

// ─── 外置多 Provider 模型库（models/catalog.json，可用 --config 覆盖/扩展） ───
const CATALOG = JSON.parse(readFileSync(new URL('./models/catalog.json', import.meta.url), 'utf8'))
const MODEL_PROFILES = CATALOG.profiles
const CATALOG_REGIONS = CATALOG.regions ?? {}

export const CATALOG_META = {
  schemaVersion: CATALOG.schemaVersion,
  updatedAt: CATALOG.updatedAt,
  stalenessWarningDays: CATALOG.stalenessWarningDays ?? 180,
  profiles: Object.keys(MODEL_PROFILES),
  regions: Object.keys(CATALOG_REGIONS),
}

export function availableProfiles() {
  return [...Object.keys(MODEL_PROFILES), ...Object.keys(CATALOG_REGIONS), 'all']
}

export function isCatalogStale(now = new Date()) {
  const updatedMs = Date.parse(CATALOG_META.updatedAt)
  if (!Number.isFinite(updatedMs)) return false
  const ageDays = (now.getTime() - updatedMs) / 86_400_000
  return ageDays > CATALOG_META.stalenessWarningDays
}

const TASK_NEED_WEIGHTS = {
  code: { reasoning: 0.25, coding: 0.45, chinese: 0.05, writing: 0.0, agentic: 0.25 },
  agentic: { reasoning: 0.25, coding: 0.2, chinese: 0.05, writing: 0.0, agentic: 0.5 },
  reasoning: { reasoning: 0.65, coding: 0.1, chinese: 0.1, writing: 0.05, agentic: 0.1 },
  writing: { reasoning: 0.15, coding: 0.0, chinese: 0.25, writing: 0.55, agentic: 0.05 },
  translate: { reasoning: 0.1, coding: 0.0, chinese: 0.45, writing: 0.4, agentic: 0.05 },
  analysis: { reasoning: 0.4, coding: 0.15, chinese: 0.15, writing: 0.15, agentic: 0.15 },
  extract: { reasoning: 0.25, coding: 0.15, chinese: 0.2, writing: 0.05, agentic: 0.35 },
  multimodal: { reasoning: 0.3, coding: 0.05, chinese: 0.15, writing: 0.1, agentic: 0.4 },
  chat: { reasoning: 0.15, coding: 0.0, chinese: 0.3, writing: 0.35, agentic: 0.2 },
  knowledge: { reasoning: 0.35, coding: 0.05, chinese: 0.25, writing: 0.25, agentic: 0.1 },
}

// Default input/output token shares by task type when expectedOutputTokens is omitted
const TASK_IO_RATIO = {
  extract: [0.88, 0.12],
  analysis: [0.82, 0.18],
  translate: [0.55, 0.45],
  writing: [0.55, 0.45],
  code: [0.65, 0.35],
  agentic: [0.75, 0.25],
  reasoning: [0.5, 0.5],
  multimodal: [0.8, 0.2],
  chat: [0.65, 0.35],
  knowledge: [0.75, 0.25],
}

// Multiplier on output tokens for thinking models to reflect hidden reasoning token overhead
const EFFORT_OUTPUT_MULTIPLIER = { low: 1.0, medium: 1.25, high: 1.55, max: 2.0 }

const PRESET_WEIGHTS = {
  quality: { q: 0.88, c: 0.08, s: 0.04 },
  balanced: { q: 0.52, c: 0.33, s: 0.15 },
  budget: { q: 0.25, c: 0.60, s: 0.15 },
  speed: { q: 0.30, c: 0.15, s: 0.55 },
}
const TIER_LEVEL = new Map([['lite', 0], ['pro', 1], ['flagship', 2]])
const FALLBACK_PROTOCOLS = new Map([
  ['anthropic', 'anthropic-messages-adaptive'],
  ['openai', 'openai-responses'],
  ['gemini', 'gemini-interactions'],
])

export function availablePresets() {
  return Object.keys(PRESET_WEIGHTS)
}

export function validatePreset(preset) {
  if (typeof preset !== 'string' || !Object.hasOwn(PRESET_WEIGHTS, preset)) {
    throw new TypeError(`preset must be one of: ${availablePresets().join(', ')}`)
  }
}

export function validateProfile(profile, models = null) {
  if (typeof profile !== 'string' || !profile.trim()) throw new TypeError('profile must be a nonempty string')
  if (models == null && !availableProfiles().includes(profile)) {
    throw new TypeError(`profile must be one of: ${availableProfiles().join(', ')}`)
  }
}

export function apiParamsFor(model, effort) {
  if (model.thinking === 'always') return {}
  const protocol = model.apiProtocol ?? FALLBACK_PROTOCOLS.get(model.provider)

  if (protocol === 'default') return {}
  if (protocol === 'anthropic-messages-adaptive') {
    return { thinking: { type: 'adaptive' }, output_config: { effort } }
  }
  if (protocol === 'openai-responses') {
    return { reasoning: { effort } }
  }
  if (protocol === 'gemini-interactions') {
    const level = effort === 'max' ? 'high' : effort
    return { generation_config: { thinking_level: level } }
  }
  if (protocol === 'xai-responses-xhigh') {
    return { reasoning: { effort: effort === 'max' ? 'xhigh' : effort } }
  }
  if (protocol === 'xai-responses-capped-medium') {
    return { reasoning: { effort: effort === 'low' ? 'low' : 'medium' } }
  }
  if (protocol === 'deepseek-chat' || protocol === 'zai-glm-binary') {
    return { thinking: { type: effort === 'low' ? 'disabled' : 'enabled' } }
  }
  if (protocol === 'zai-glm-effort') {
    return { thinking: { type: effort === 'low' ? 'disabled' : 'enabled' }, reasoning_effort: effort }
  }
  if (protocol === 'kimi-chat') {
    const mapped = effort === 'medium' ? 'high' : effort
    return { reasoning_effort: mapped }
  }
  if (protocol === 'kimi-legacy-binary') {
    return effort === 'low' ? { thinking: { type: 'disabled' } } : { thinking: { type: 'enabled', keep: 'all' } }
  }
  if (protocol === 'qwen-dashscope-effort' || protocol === 'ark-chat-effort' || protocol === 'openai-chat-effort') {
    return { reasoning_effort: effort }
  }
  // Generic thinking controls for custom catalogs.
  if (model.thinking === 'effort') return { reasoning_effort: effort }
  if (model.thinking === 'binary') {
    return effort === 'low' ? { thinking: { type: 'disabled' } } : { thinking: { type: 'enabled', keep: 'all' } }
  }
  return {}
}

function effectiveInputPrice(model, cacheHitRate = 0) {
  if (!Number.isFinite(model.priceIn) || model.priceIn < 0) return null
  if (!cacheHitRate) return model.priceIn
  if (Number.isFinite(model.priceInCached) && model.priceInCached >= 0) {
    return model.priceIn * (1 - cacheHitRate) + model.priceInCached * cacheHitRate
  }
  // Never fabricate a cache discount during hard budget validation
  return model.priceIn
}

function estimatedCost(model, { inputTokens, expectedOutputTokens, cacheHitRate = 0, budgetMissingFields = [] }) {
  if (budgetMissingFields.length) return null
  const priceIn = effectiveInputPrice(model, cacheHitRate)
  if (expectedOutputTokens == null || priceIn === null ||
      !Number.isFinite(model.priceOut) || model.priceOut < 0) return null
  const cost = (inputTokens * priceIn + expectedOutputTokens * model.priceOut) / 1_000_000
  return Number.isFinite(cost) ? cost : null
}

function effectiveBlendedPrice(model, profile) {
  const req = profile.requirements ?? {}
  const priceIn = effectiveInputPrice(model, req.cacheHitRate ?? 0)
  if (priceIn === null || !Number.isFinite(model.priceOut) || model.priceOut < 0) return null
  const effort = profile.effort?.value ?? 'high'
  const thinkingMult = model.thinking === 'always' || (model.thinking && effort !== 'low')
    ? (EFFORT_OUTPUT_MULTIPLIER[effort] ?? 1.0)
    : 1.0
  let inWeight, outWeight
  if (typeof req.expectedOutputTokens === 'number' && typeof req.inputTokens === 'number' && (req.inputTokens + req.expectedOutputTokens) > 0) {
    // Explicit expectedOutputTokens already includes billable reasoning tokens (avoid double-counting)
    const total = req.inputTokens + req.expectedOutputTokens
    inWeight = req.inputTokens / total
    outWeight = req.expectedOutputTokens / total
  } else {
    const [baseIn, baseOut] = TASK_IO_RATIO[profile.taskType?.value] ?? [0.75, 0.25]
    const effOut = baseOut * thinkingMult
    const total = baseIn + effOut
    inWeight = baseIn / total
    outWeight = effOut / total
  }
  return priceIn * inWeight + model.priceOut * outWeight
}

function blendedTaskWeights(profile) {
  const primary = Object.hasOwn(TASK_NEED_WEIGHTS, profile.taskType.value)
    ? TASK_NEED_WEIGHTS[profile.taskType.value] : TASK_NEED_WEIGHTS.knowledge
  const validSecondaries = (profile.secondaryTaskTypes ?? []).filter(item => Object.hasOwn(TASK_NEED_WEIGHTS, item.value))
  if (!validSecondaries.length) return primary
  const weightSum = validSecondaries.reduce((acc, item) => acc + (item.weight > 0 ? item.weight : 1), 0)
  const alpha = 0.75
  const beta = 0.25
  const merged = {}
  for (const dim of Object.keys(primary)) {
    let secVal = 0
    for (const item of validSecondaries) {
      const share = (item.weight > 0 ? item.weight : 1) / weightSum
      secVal += (TASK_NEED_WEIGHTS[item.value][dim] ?? 0) * share
    }
    merged[dim] = primary[dim] * alpha + secVal * beta
  }
  return merged
}

function checkModel(model, requirements, cost) {
  const reasons = []
  if (model.deprecated === true) reasons.push('模型已退役，不参与路由')
  for (const modality of requirements.modalities) {
    if (model.modalities?.[modality] !== true) reasons.push(`不支持 ${modality} 输入`)
  }
  if (requirements.contextTokens > 0 && (!Number.isFinite(model.contextK) || model.contextK * 1000 < requirements.contextTokens)) {
    reasons.push(`上下文窗口不足，需要 ${requirements.contextTokens} token`)
  }
  const missingTools = requirements.tools.filter(tool => !Array.isArray(model.tools) || !model.tools.includes(tool))
  if (missingTools.length) reasons.push(`未声明工具能力：${missingTools.join('、')}`)
  if (requirements.maxEstimatedUsd !== null) {
    const budget = requirements.maxEstimatedUsd
    if (cost === null) {
      const missing = requirements.budgetMissingFields ?? []
      reasons.push(missing.length ? `缺少 ${missing.join('、')}，无法验证预算`
        : requirements.expectedOutputTokens === null ? '缺少预计输出 token，无法验证预算' : '缺少有效报价，无法验证预算')
    } else if (cost - budget > Math.max(cost, budget) * (4 * Number.EPSILON)) {
      reasons.push(`预计费用 $ ${cost} 超出预算 $ ${budget}`)
    }
  }
  return reasons
}

function validateModels(models) {
  if (!Array.isArray(models)) throw new TypeError('models must be an array')
  const ids = new Set()
  for (const [index, model] of models.entries()) {
    if (!isObject(model) || typeof model.id !== 'string' || !model.id.trim() || ids.has(model.id)) {
      throw new TypeError(`Invalid or duplicate models[${index}].id`)
    }
    ids.add(model.id)
    if (!TIER_LEVEL.has(model.tier)) throw new TypeError(`Invalid models[${index}].tier`)
    for (const key of ['priceIn', 'priceInCached', 'priceOut', 'speedTps', 'contextK']) {
      if (model[key] != null && (!Number.isFinite(model[key]) || model[key] < 0)) {
        throw new TypeError(`Invalid models[${index}].${key}`)
      }
    }
    if (model.caps != null && (!isObject(model.caps) ||
        Object.values(model.caps).some(value => !Number.isFinite(value) || value < 0 || value > 10))) {
      throw new TypeError(`Invalid models[${index}].caps`)
    }
    if (model.modalities != null && (!isObject(model.modalities) ||
        Object.values(model.modalities).some(value => typeof value !== 'boolean'))) {
      throw new TypeError(`Invalid models[${index}].modalities`)
    }
    if (model.tools != null && (!Array.isArray(model.tools) || model.tools.some(tool => typeof tool !== 'string'))) {
      throw new TypeError(`Invalid models[${index}].tools`)
    }
    if (model.deprecated != null && typeof model.deprecated !== 'boolean') {
      throw new TypeError(`Invalid models[${index}].deprecated`)
    }
  }
}

export function rank(profile, models, preset = 'balanced', { calibration = null } = {}) {
  validatePreset(preset)
  validateModels(models)
  return rankModels(profile, models, preset, calibration)
}

function rankModels(profile, models, preset, calibration) {
  const need = blendedTaskWeights(profile)
  const w = PRESET_WEIGHTS[profile.effort.value === 'max' ? 'quality' : preset]
  const complexityBoost = profile.complexity.value / 100
  const requirements = profile.requirements ?? {
    modalities: profile.modality && profile.modality !== 'none' ? [profile.modality] : [],
    tools: [], inputTokens: profile.estTokensIn,
    contextTokens: profile.needsLongContext ? Math.ceil(profile.estTokensIn * 1.6) : 0,
    expectedOutputTokens: null, cacheHitRate: 0, maxEstimatedUsd: null,
  }
  const filteredOut = []
  const candidates = []
  for (const model of models) {
    const cost = estimatedCost(model, requirements)
    const reasons = checkModel(model, requirements, cost)
    if (reasons.length) filteredOut.push({ id: model.id, why: reasons.join('；'), reasons })
    else candidates.push({ model, cost })
  }
  const maxPrice = Math.max(...candidates.map(({ model }) => model.priceOut ?? 0), 1)
  const maxTps = Math.max(...candidates.map(({ model }) => model.speedTps ?? 0), 1)

  const results = candidates.map(({ model: m, cost }) => {
    let q = 0
    const contributions = []
    for (const [dim, weight] of Object.entries(need)) {
      if (weight <= 0) continue
      const cap = m.caps?.[dim] ?? 0
      q += weight * cap
      contributions.push({ dim, cap, v: weight * cap })
    }
    if (m.tier === 'flagship') q += complexityBoost * 0.4
    if (m.tier === 'lite') q -= complexityBoost * 0.5
    if (profile.chineseRatio > 0.5) q += ((m.caps?.chinese ?? 0) - 8.5) * 0.06
    const qClamped = Math.max(0, Math.min(10, q))
    const quality = Math.pow(qClamped / 10, 3) * 100

    const blended = effectiveBlendedPrice(m, profile)
    const costScore = blended !== null && Number.isFinite(blended) && blended >= 0
      ? Math.max(2, 100 - (Math.log10(blended + 0.05) + 1.3) / (Math.log10(maxPrice + 0.05) + 1.3) * 100) : 2
    const speedScore = ((m.speedTps ?? 0) / maxTps) * 100
    let total = w.q * quality + w.c * costScore + w.s * speedScore

    const penalties = []
    if (m.thinking === 'always' && profile.effort.value === 'low') {
      total -= 4
      penalties.push({ reason: 'always_thinking_on_low_effort', delta: -4 })
    }
    const highspeedPenalty = /highspeed/i.test(m.id) && preset !== 'speed'
    if (highspeedPenalty) {
      total -= 8
      penalties.push({ reason: 'highspeed_non_speed_preset', delta: -8 })
    }
    if (m.tier === 'flagship' && profile.effort.value === 'low' && preset !== 'quality') {
      total -= 8
      penalties.push({ reason: 'flagship_on_low_effort', delta: -8 })
    }
    if (m.tier === 'flagship' && preset === 'balanced' && profile.effort.value === 'medium' &&
        profile.stakes === 'low' && !profile.hold && profile.complexity.value < 40) {
      total -= 4
      penalties.push({ reason: 'flagship_on_medium_low_complexity', delta: -4 })
    }

    const cal = evaluateCalibration(calibration, profile.taskType.value, m.id, quality)
    if (cal.calibrated) total += cal.scoreDelta

    contributions.sort((a, b) => b.v - a.v)
    const reasons = contributions.slice(0, 2).filter(c => c.v > 0.5).map(c => `${c.dim} ${c.cap.toFixed(1)}`)
    const apiParams = apiParamsFor(m, profile.effort.value)
    const adjustable = Object.keys(apiParams).length > 0
    if (adjustable && (m.thinking === 'effort' || m.thinking === 'budget')) reasons.push(`支持按推荐档 ${profile.effort.value} 调节思考`)
    if (adjustable && (m.thinking === 'binary' || m.thinking === 'budget') && profile.effort.value === 'low') reasons.push('简单任务可降低或关闭思考')
    if (cal.calibrated) reasons.push(`经验贝叶斯校准：历史成功率 ${(cal.successProbability.value * 100).toFixed(1)}%（n=${cal.successProbability.samples}）`)
    const risks = []
    if (m.thinking === 'always' && profile.effort.value === 'low') risks.push('始终思考，简单任务也可能产生推理 token')
    if (highspeedPenalty) risks.push('速度溢价：适合速度优先或长输出')
    if (m.speedTps < 45) risks.push('输出偏慢')
    if (profile.stakes === 'high' && m.tier !== 'flagship') risks.push('高失败影响，建议人工复核')
    if (cal.calibrated && cal.avgRetries >= 1) risks.push(`历史平均重试 ${cal.avgRetries} 次`)

    return {
      id: m.id, apiModel: m.apiModel ?? m.id, apiProtocol: m.apiProtocol ?? null, name: m.name, provider: m.provider ?? null, tier: m.tier,
      total: Math.round(total * 10) / 10,
      scoreKind: cal.calibrated ? 'calibrated' : 'heuristic',
      calibration: cal.calibrated ? 'empirical_bayes' : 'uncalibrated',
      calibrationDelta: cal.calibrated ? cal.scoreDelta : 0,
      successProbability: cal.successProbability,
      quality: Math.round(quality), costScore: Math.round(costScore), speedScore: Math.round(speedScore),
      penalties,
      estimatedCostUsd: { value: cost, kind: cost === null ? 'missing' : 'estimated' },
      thinking: m.thinking, apiParams,
      reasons, risks, note: m.note,
    }
  })
  return { ranking: results.sort((a, b) => b.total - a.total), filteredOut }
}

function selected(candidate, effort) {
  return candidate ? { model: candidate.id, tier: candidate.tier, effort, apiParams: candidate.apiParams } : null
}

function applyHold(p, candidates, before) {
  const action = p.hold ? (p.holdMode ?? 'raise_tier_and_effort') : 'none'
  const preferredTier = action === 'raise_tier_and_effort' ? (p.stakes === 'high' ? 'flagship' : 'pro') : null
  let preferred = []
  if (action === 'raise_effort_only' && before) {
    preferred = candidates.filter(model => model.id === before.model)
  } else if (preferredTier !== null) {
    preferred = candidates.filter(model => TIER_LEVEL.get(model.tier) >= TIER_LEVEL.get(preferredTier))
  }
  const ranking = preferred.length && preferred[0] !== candidates[0]
    ? [...preferred, ...candidates.filter(candidate => !preferred.includes(candidate))]
    : candidates
  const after = selected(ranking[0], p.effort.value)
  const compared = before !== null && after !== null
  const tierRaised = compared && TIER_LEVEL.get(after.tier) > TIER_LEVEL.get(before.tier)
  const effortRaised = compared && p.effort.beforeHold !== p.effort.value
  const apiParamsChanged = compared && JSON.stringify(before.apiParams) !== JSON.stringify(after.apiParams)
  const changes = []
  if (tierRaised) changes.push(`模型档位 ${before.tier} → ${after.tier}`)
  if (effortRaised) changes.push(`思考建议 ${before.effort} → ${after.effort}`)
  if (compared && before.model !== after.model && !tierRaised) changes.push(`首选模型 ${before.model} → ${after.model}`)
  if (p.hold && action === 'raise_tier_and_effort' && after && !preferred.length) {
    changes.push(`没有满足硬约束的 ${preferredTier} 档候选`)
  }
  const explanation = !p.hold ? '' : !after ? '硬约束筛选后没有可推荐模型'
    : changes.length ? changes.join('；') : `门控前后的首选均为 ${after.model} / ${after.effort}`
  return {
    ranking,
    gate: { triggered: p.hold, action, preferredTier, before, after, tierRaised, effortRaised, apiParamsChanged, explanation },
  }
}

export function modelsFor(profile = 'kimi') {
  validateProfile(profile)
  if (profile === 'all') return structuredClone(Object.values(MODEL_PROFILES).flat())
  if (Object.hasOwn(CATALOG_REGIONS, profile)) {
    return structuredClone(CATALOG_REGIONS[profile].flatMap(name => MODEL_PROFILES[name] ?? []))
  }
  return structuredClone(MODEL_PROFILES[profile])
}

function resolveCalibration(calibration, calibrationLogPath, minCalibrationSamples) {
  if (calibration) return calibration
  if (!calibrationLogPath) return null
  try {
    const log = readFeedbackLog(feedbackLogPath(calibrationLogPath))
    if (log.missing) return null
    return buildCalibration(log, {
      minSamples: minCalibrationSamples ?? DEFAULT_MIN_SAMPLES,
      policyVersion: POLICY_VERSION,
      matchedOnly: true,
    })
  } catch {
    return { unavailable: true }
  }
}

export function decide(prompt, {
  profile = 'kimi',
  preset = 'balanced',
  models = null,
  context,
  calibration = null,
  calibrationLogPath = null,
  minCalibrationSamples,
} = {}) {
  const p = analyze(prompt, context)
  validatePreset(preset)
  if (models != null) validateProfile(profile, models)
  const modelList = models ?? modelsFor(profile)
  validateModels(modelList)
  const cal = resolveCalibration(calibration, calibrationLogPath, minCalibrationSamples)
  const ranked = rankModels(p, modelList, preset, cal)
  const before = p.effort.beforeHold === p.effort.value ? ranked.ranking[0] : rankModels({
    ...p, effort: { ...p.effort, value: p.effort.beforeHold },
  }, modelList, preset, cal).ranking[0]
  const { ranking, gate } = applyHold(p, ranked.ranking, selected(before, p.effort.beforeHold))
  const top = ranking[0]
  const missingFields = p.requirements.budgetMissingFields
  return {
    profile: p,
    preset,
    effectivePreset: p.effort.value === 'max' ? 'quality' : preset,
    modelProfile: profile,
    policyVersion: POLICY_VERSION,
    routeId: null,
    recommendation: top ? {
      model: top.id,
      apiModel: top.apiModel ?? top.id,
      apiProtocol: top.apiProtocol ?? null,
      modelName: top.name,
      provider: top.provider,
      score: top.total, scoreKind: top.scoreKind, calibration: top.calibration,
      effort: p.effort.value,
      apiParams: top.apiParams,
      thinkingNote: top.thinking === 'always' ? '该模型始终思考，档位不可调'
        : Object.keys(top.apiParams).length === 0 ? '使用端点默认思考设置'
          : top.thinking === 'binary' ? '思考为开关式，按 apiParams 设置'
            : top.thinking === 'budget' ? '思考按 token 预算分档，按 apiParams 设置'
              : '按 apiParams 设置思考档位',
      successProbability: top.successProbability,
    } : null,
    ranking,
    filteredOut: ranked.filteredOut,
    policy: {
      hold: p.hold,
      holdMode: p.holdMode,
      holdReasons: p.holdReasons,
      rule: '先检查硬约束，HOLD 按影响与清晰度区分“仅提思考档”或“提模型+思考档”，记录实际变化。',
      gate,
      constraints: missingFields.length ? { status: 'incomplete', missingFields }
        : { status: top ? 'satisfied' : 'no_eligible_models' },
    },
  }
}

export function explainRoute(prompt, options = {}) {
  const report = decide(prompt, options)
  const p = report.profile
  return {
    policyVersion: report.policyVersion,
    preset: report.preset,
    modelProfile: report.modelProfile,
    taskSummary: {
      primary: p.taskType.value,
      secondary: p.secondaryTaskTypes.map(item => item.value),
      complexity: p.complexity.value,
      effort: p.effort.value,
      effortEvidence: p.effort.evidence,
      ambiguity: p.ambiguity.value,
      failureImpact: p.failureImpact.value,
      evidence: [...p.taskType.evidence, ...p.complexity.evidence, ...p.failureImpact.evidence],
    },
    winner: report.recommendation ? {
      model: report.recommendation.model,
      provider: report.recommendation.provider,
      effort: report.recommendation.effort,
      score: report.recommendation.score,
      scoreKind: report.recommendation.scoreKind,
      apiParams: report.recommendation.apiParams,
      successProbability: report.recommendation.successProbability,
    } : null,
    holdGate: report.policy.gate,
    constraints: report.policy.constraints,
    candidates: report.ranking.map((item, idx) => ({
      rank: idx + 1,
      id: item.id,
      provider: item.provider,
      tier: item.tier,
      total: item.total,
      quality: item.quality,
      costScore: item.costScore,
      speedScore: item.speedScore,
      calibrationDelta: item.calibrationDelta,
      penalties: item.penalties,
      reasons: item.reasons,
      risks: item.risks,
    })),
    filteredOut: report.filteredOut,
  }
}

function holdText(report) {
  return report.policy.hold
    ? `HOLD：${report.policy.holdReasons.join('；')}。${report.policy.gate.explanation}`
    : ''
}

function formatReport(r) {
  const p = r.profile
  const secondaryText = p.secondaryTaskTypes?.length
    ? `，次要：${p.secondaryTaskTypes.map(s => s.value).join('、')}`
    : ''
  const lines = [
    `任务画像：${p.taskType.value}${secondaryText}（分类依据 ${p.taskType.confidenceKind}，未校准分值 ${p.taskType.confidence}）`,
    `复杂度：${p.complexity.value}/100 ｜ 需求不明确程度：${p.ambiguity.value} ｜ 失败影响：${p.stakes} ｜ 输入 ${p.estTokensIn} tok（${p.requirements.inputTokensKind}）｜ 模态：${p.modalities.join('、') || 'none'}`,
    `推荐思考建议：${p.effort.value.toUpperCase()}（${p.effort.evidence.join('；')}）`,
  ]
  if (p.ambiguity.reasons.length) lines.push(`需补充：${p.ambiguity.missingFields.join('、')}。${p.ambiguity.reasons.join('；')}`)
  if (r.policy.hold) lines.push(holdText(r))
  if (r.recommendation) {
    const rec = r.recommendation
    const scoreLabel = rec.scoreKind === 'calibrated' ? '经验贝叶斯校准分' : '启发式综合分'
    lines.push('', `★ 首选：${rec.modelName}（${scoreLabel} ${rec.score}）`)
    if (rec.successProbability?.status === 'calibrated') {
      const sp = rec.successProbability
      lines.push(`  历史观测后验成功率：${(sp.value * 100).toFixed(1)}%（正态近似 95% 区间 ${(sp.lower95 * 100).toFixed(1)}%–${(sp.upper95 * 100).toFixed(1)}%，n=${sp.samples}）`)
    }
    lines.push(`  调用参数：${JSON.stringify(rec.apiParams)}  ${rec.thinkingNote}`, '', '候选排行：')
    for (const [i, m] of r.ranking.entries()) {
      const calNote = m.calibrationDelta ? ` / 校准 ${m.calibrationDelta > 0 ? '+' : ''}${m.calibrationDelta}` : ''
      lines.push(`  ${i + 1}. ${m.name}  总分 ${m.total}（契合 ${m.quality} / 省钱 ${m.costScore} / 速度 ${m.speedScore}${calNote}）`)
      if (m.reasons.length) lines.push(`     ✓ ${m.reasons.join('；')}`)
      if (m.risks.length) lines.push(`     ! ${m.risks.join('；')}`)
    }
  } else {
    lines.push('! 没有满足硬约束的候选')
  }
  if (r.filteredOut.length) lines.push(`已过滤：${r.filteredOut.map(f => `${f.id}（${f.why}）`).join('、')}`)
  if (r.routeId) lines.push(`routeId：${r.routeId}`)
  if (r.recording?.status === 'failed') lines.push(r.recording.reason)
  return lines.join('\n')
}

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') {
      args._.push(...argv.slice(i + 1))
      break
    }
    if (!arg.startsWith('--')) {
      args._.push(arg)
      continue
    }
    const key = arg.slice(2)
    if (['json', 'shadow', 'record', 'calibrate'].includes(key)) args[key] = true
    else if (['profile', 'preset', 'config', 'context', 'log', 'days', 'since', 'rotate'].includes(key)) {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new TypeError(`Missing value for --${key}`)
      args[key] = argv[++i]
    } else throw new TypeError(`Unknown option --${key}`)
  }
  return args
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8').replace(/^\ufeff/u, '')
}

function readJsonFile(path, name) {
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\ufeff/u, ''))
  } catch {
    throw new TypeError(`Unable to read valid JSON from ${name}`)
  }
}

export function readConfig(path) {
  const config = path ? readJsonFile(path, '--config') : {}
  if (!isObject(config)) throw new TypeError('--config must contain a JSON object')
  if (config.models != null) validateModels(config.models)
  if (config.profile !== undefined) validateProfile(config.profile, config.models)
  if (config.preset !== undefined) validatePreset(config.preset)
  return config
}

function writeExit(str, code = 0) {
  process.stdout.write(str.endsWith('\n') || str === '' ? str : str + '\n', () => process.exit(code))
}

function maybeRecord(report, args, entrypoint) {
  if (!args.shadow && !args.record) return report
  return recordRoute(report, { mode: args.shadow ? 'shadow' : 'recommendation', entrypoint, logPath: args.log, rotate: args.rotate })
}

async function runHook(args, options) {
  const payload = JSON.parse(await readStdin() || '{}')
  const prompt = payload.prompt ?? payload.message ?? ''
  const context = Object.hasOwn(payload, 'context') ? payload.context : options.context
  // Preserve the legacy short-message filter for prompt-only hook events.
  if (String(prompt).trim().length < 8 && context === undefined) return writeExit('{}')
  if (!String(prompt).trim() && !context?.goal && !context?.taskType) return writeExit('{}')
  const r = maybeRecord(decide(prompt, { ...options, context }), args, 'hook')
  if (args.shadow || !r.recommendation) return writeExit('{}')
  const rec = r.recommendation
  const calTag = rec.scoreKind === 'calibrated' ? '已校准' : '未校准'
  const detail = `[model-router] 任务=${r.profile.taskType.value}（${calTag}） 复杂度=${r.profile.complexity.value}/100` +
    ` → 推荐模型 ${rec.modelName}，思考建议 ${rec.effort.toUpperCase()}（调用参数 ${JSON.stringify(rec.apiParams)}）。` +
    (r.policy.hold ? holdText(r) + '。' : '') + (r.routeId ? `routeId=${r.routeId}。` : '')
  writeExit(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: detail + '此建议仅供参考。' },
  }))
}

async function main() {
  const argv = process.argv.slice(2)
  let cmd = argv[0]
  try {
    const args = parseArgs(argv)
    cmd = args._.shift() ?? 'decide'
    if (cmd === 'feedback') {
      let feedback
      try {
        feedback = args._[0] ? readJsonFile(args._[0], 'feedback file') : JSON.parse(await readStdin())
      } catch {
        throw new TypeError('Unable to read valid feedback JSON')
      }
      return writeExit(JSON.stringify(recordFeedback(feedback, args.log, { rotate: args.rotate }), null, 2))
    }
    if (cmd === 'rotate-log') {
      return writeExit(JSON.stringify(rotateFeedbackLog(args.log), null, 2))
    }
    if (cmd === 'stats') {
      const days = args.days !== undefined ? Number(args.days) : undefined
      const log = readFeedbackLog(feedbackLogPath(args.log), { days, since: args.since })
      const summary = executionSummary(log)
      const out = {
        missing: Boolean(log.missing),
        totalRoutes: log.routes.size,
        malformed: log.malformed,
        orphaned: log.orphaned,
        ...summary,
      }
      return writeExit(JSON.stringify(out, null, 2))
    }

    const config = readConfig(args.config)
    const profile = args.profile ?? config.profile ?? 'kimi'
    const preset = args.preset ?? config.preset ?? 'balanced'
    const models = config.models ?? null
    validateProfile(profile, models)
    validatePreset(preset)
    if (cmd === 'models') {
      const list = models ?? modelsFor(profile)
      return writeExit(JSON.stringify(list, null, 2))
    }
    if (cmd === 'policy') {
      const staleNote = isCatalogStale() ? `（提示：模型目录快照 ${CATALOG_META.updatedAt} 已超过 ${CATALOG_META.stalenessWarningDays} 天，建议更新）` : ''
      return writeExit([
        `路由策略 ${POLICY_VERSION}（模型目录快照 ${CATALOG_META.updatedAt}${staleNote}）`,
        '1. 分别识别主/次任务类型、复杂度、需求不明确程度和失败影响，支持 low/medium/high/max 四档思考建议。',
        '2. 先检查模态、工具、上下文窗口与估算预算（支持 cacheHitRate 缓存命中折算）。',
        '3. HOLD 按影响与清晰度区分“仅提思考档”或“提模型+思考档”，输出实际改动与备选限制。',
        '4. --calibrate 启用本地反馈日志的经验贝叶斯校准；--shadow 记录影子建议；--record 生成可用于反馈的 routeId。',
        `5. 内置模型库：${availableProfiles().join(' / ')}。`,
      ].join('\n'))
    }

    const context = args.context ? readJsonFile(args.context, '--context') : undefined
    const calibrationLogPath = args.calibrate ? (args.log ?? feedbackLogPath()) : null
    const options = { profile, preset, models, context, calibrationLogPath }
    if (cmd === 'hook') return await runHook(args, options)
    if (cmd === 'explain') {
      let prompt = args._.join(' ')
      if (!prompt && !process.stdin.isTTY) prompt = (await readStdin()).trim()
      if (!prompt && !context?.goal && !context?.taskType) throw new TypeError('Provide a prompt or a structured goal')
      return writeExit(JSON.stringify(explainRoute(prompt, options), null, 2))
    }
    if (cmd !== 'decide') throw new TypeError('Use decide, explain, models, policy, stats, rotate-log, hook or feedback')
    let prompt = args._.join(' ')
    if (!prompt && !process.stdin.isTTY) prompt = (await readStdin()).trim()
    if (!prompt && !context?.goal && !context?.taskType) throw new TypeError('Provide a prompt or a structured goal')
    const r = maybeRecord(decide(prompt, options), args, 'cli')
    if (args.shadow) {
      if (r.recording.status === 'failed') throw new Error(r.recording.reason)
      return writeExit(`[shadow] 已记录 routeId=${r.routeId}`)
    }
    writeExit(args.json ? JSON.stringify(r, null, 2) : formatReport(r))
  } catch (error) {
    if (cmd === 'hook') return writeExit('{}')
    process.stderr.write(`[model-router] ${error.message}\n`, () => process.exit(1))
  }
}

function isMain() {
  try {
    return process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}
if (isMain()) await main()
