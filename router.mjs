#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isObject } from './lib/context.mjs'
import { configModel, publicLabel } from './lib/metadata.mjs'
import { analyze, repairRisk } from './lib/task-profile.mjs'
import { applyRepairUtility } from './lib/repair-utility.mjs'
import { forecastAgenticSessionCost, summarizeBudgetGuard } from './lib/session-cost.mjs'
import { feedbackLogPath, readFeedbackLog, recordFeedback, recordRoute, rotateFeedbackLog } from './lib/feedback.mjs'
import { buildCalibration, classificationConfidence, DEFAULT_MIN_SAMPLES, evaluateCalibration } from './lib/calibration.mjs'
import { scanWorkspace } from './lib/workspace-radar.mjs'
import { integrateAgenticSessionCost, physicsOptions, simulateRanking, trajectory } from './lib/physics-sim.mjs'
import { escalationAdvice, evaluateHealth, healthAlternative, prepareGuard } from './lib/session-guard.mjs'
import { publicClientResult, disconnectClient, inspectClients, lockCodexConfig, SUPPORTED_CLIENT_IDS, syncClients, unlockCodexConfig } from './lib/clients.mjs'
import { createLockProxy } from './lib/lock-proxy.mjs'
import { createAutoProxy } from './lib/auto-proxy.mjs'
import { AADualChannelClient } from './lib/aa-client.mjs'
import { createRecommendServer } from './lib/recommend-server.mjs'
import { defaultSessionLockPath, endpointKey, filterModelsByWhitelist, modelIdentifier, SessionLockStore } from './lib/session-lock.mjs'
import { executionSummary } from './eval/evaluate.mjs'

export { analyze, SessionLockStore, filterModelsByWhitelist }
export const POLICY_VERSION = 'rules-v3.4.0'
const REFERENCE = Symbol('reference')
const PINNED = Symbol('pinned')

// ─── 外置多 Provider 模型库（models/catalog.json，可用 --config 覆盖/扩展） ───
function loadCatalog() {
  try {
    const catalog = JSON.parse(readFileSync(new URL('./models/catalog.json', import.meta.url), 'utf8'))
    if (!isObject(catalog.profiles) || !Array.isArray(catalog.profiles.kimi)) throw new Error()
    for (const [profile, models] of Object.entries(catalog.profiles)) {
      if (!publicLabel(profile) || !Array.isArray(models)) throw new Error()
    }
    for (const [region, names] of Object.entries(catalog.regions ?? {})) {
      if (!publicLabel(region) || !Array.isArray(names) || names.some(name => !Object.hasOwn(catalog.profiles, name))) throw new Error()
    }
    validateModels(Object.values(catalog.profiles).flat())
    return catalog
  } catch {
    // A missing catalog is not a license to invent model capabilities.
    return { profiles: { kimi: [] }, degraded: true }
  }
}
const TIER_LEVEL = new Map([['lite', 0], ['pro', 1], ['flagship', 2]])
const CATALOG = loadCatalog()
const MODEL_PROFILES = CATALOG.profiles
const CATALOG_NOTES = new Set(Object.values(MODEL_PROFILES).flat().map(m => m.note).filter(Boolean))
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
  if (!CATALOG.degraded && models == null && !availableProfiles().includes(profile)) {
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
    if (!isObject(model) || !modelIdentifier(model.id) || ids.has(model.id)) {
      throw new TypeError(`Invalid or duplicate models[${index}].id`)
    }
    ids.add(model.id)
    for (const key of ['clientModelId', 'provider', 'apiModel', 'apiProtocol']) {
      if (model[key] != null && !modelIdentifier(model[key])) throw new TypeError('Invalid model identifier')
    }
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

function rankModels(profile, models, preset, calibration, shift = 0) {
  const need = { ...blendedTaskWeights(profile) }
  const prior = profile.complexity.codePrior ?? 0
  if (prior) for (const dim of Object.keys(need)) need[dim] += prior * (TASK_NEED_WEIGHTS.code[dim] - need[dim])
  const base = PRESET_WEIGHTS[profile.effort.value === 'max' ? 'quality' : preset]
  const w = { ...base }
  if (shift && profile.effort.value !== 'max' && profile.stakes !== 'high') {
    w.q += shift
    w.c *= (1 - w.q) / (1 - base.q)
    w.s *= (1 - w.q) / (1 - base.q)
  }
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
    if (reasons.length) filteredOut.push({ id: model.id, clientModelId: model.clientModelId ?? model.id, why: reasons.join('；'), reasons })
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
      id: m.id,
      clientModelId: m.clientModelId ?? m.apiModel ?? m.id,
      catalogMatch: ['fallback', 'alias'].includes(m.catalogMatch) ? m.catalogMatch : 'exact',
      apiModel: m.apiModel ?? m.id,
      apiProtocol: m.apiProtocol ?? null,
      name: publicLabel(m.name, m.id),
      provider: m.provider ?? null,
      tier: m.tier,
      total: Math.round(total * 10) / 10,
      scoreKind: cal.calibrated ? 'calibrated' : 'heuristic',
      calibration: cal.calibrated ? 'empirical_bayes' : 'uncalibrated',
      calibrationDelta: cal.calibrated ? cal.scoreDelta : 0,
      successProbability: cal.successProbability,
      quality: Math.round(quality), costScore: Math.round(costScore), speedScore: Math.round(speedScore),
      penalties,
      estimatedCostUsd: { value: cost, kind: cost === null ? 'missing' : 'estimated' },
      thinking: publicLabel(m.thinking), apiParams,
      reasons, risks, note: CATALOG_NOTES.has(m.note) ? m.note : null,
    }
  })
  return { ranking: results.sort((a, b) => b.total - a.total), filteredOut }
}

function selected(candidate, effort) {
  return candidate ? { model: candidate.id, tier: candidate.tier, effort, apiParams: candidate.apiParams } : null
}

// Compare feasible models after session penalties. Calibration is already in
// total; convert its points to quality units for the admission test only.
function preferRepairQuality(ranking, risk, qualityWeight) {
  if (!risk || ranking.length < 2) return null
  const quality = item => Math.max(0, Math.min(100, item.quality + item.calibrationDelta / qualityWeight))
  const minimum = Math.max(...ranking.map(quality)) * risk.ratio
  if (quality(ranking[0]) >= minimum) return null
  const eligible = [], rest = []
  for (const item of ranking) {
    const adjusted = quality(item)
    item.repairQuality = { value: Math.round(adjusted * 1000) / 1000, eligible: adjusted >= minimum }
    if (!item.repairQuality.eligible) {
      item.risks.push('低于本次修复任务的相对质量要求')
      rest.push(item)
      continue
    }
    // Moderate risk: retain full calibration, but reduce the marginal return
    // of heuristic quality above the target so cost and speed still matter.
    if (risk.risk === 'medium' && item.quality > minimum) {
      const delta = -Math.round((item.quality - minimum) * qualityWeight * 0.5 * 1000) / 1000
      item.total = Math.round((item.total + delta) * 1000) / 1000
      item.penalties.push({ reason: 'repair_diminishing_returns', delta })
    }
    item.reasons.push(`修复任务达到候选相对质量要求 ${risk.ratio * 100}%`)
    eligible.push(item)
  }
  eligible.sort((a, b) => b.total - a.total)
  ranking.splice(0, ranking.length, ...eligible, ...rest)
  return { ...risk, minimum: Math.round(minimum * 1000) / 1000, eligible: eligible.length }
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
  if (CATALOG.degraded) return []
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
    const resolved = buildCalibration(log, {
      minSamples: minCalibrationSamples ?? DEFAULT_MIN_SAMPLES,
      policyVersion: POLICY_VERSION,
      matchedOnly: true,
    })
    if (log.malformed) resolved.unavailable = true
    return resolved
  } catch {
    return { unavailable: true }
  }
}

// A shadow pass never supplies the executable recommendation. This also lets the
// offline harness exercise the exact same wrapper against the pinned legacy policy.
export function shadowRoute(baseline, prompt, options = {}) {
  const candidate = decide(prompt, { ...options, mode: 'active', [REFERENCE]: baseline })
  const vnext = { ...candidate.vnext, mode: 'shadow', projectedWinner: candidate.recommendation?.model ?? null }
  if (vnext.healthSwitch) vnext.healthSwitch = { ...vnext.healthSwitch, applied: false }
  return { ...baseline, vnext, escalationAdvice: candidate.escalationAdvice,
    ...(candidate.degraded ? { degraded: true } : {}) }
}

export function decide(prompt, {
  profile = 'kimi',
  preset = 'balanced',
  models = null,
  availableModels = null,
  context,
  calibration = null,
  calibrationLogPath = null,
  minCalibrationSamples,
  vnext = {},
  mode = vnext?.mode ?? 'shadow',
  guard = null,
  [REFERENCE]: legacy,
  [PINNED]: pinned = false,
} = {}) {
  if (mode === 'shadow') {
    const cal = resolveCalibration(calibration, calibrationLogPath, minCalibrationSamples)
    const options = { profile, preset, models, availableModels, context, calibration: cal, guard, vnext, [PINNED]: pinned }
    return shadowRoute(decide(prompt, { ...options, mode: 'off' }), prompt, options)
  }
  const active = mode === 'active'
  const enabled = mode !== 'off'
  const limits = physicsOptions(vnext)
  const p = analyze(prompt, context, { applyRadar: active })
  if (active && limits.temperature !== 1 && p.taskType.confidenceKind === 'heuristic') {
    p.taskType.confidence = classificationConfidence(p.taskType.confidence, limits.temperature)
    p.taskType.temperature = limits.temperature
  }
  validatePreset(preset)
  validateProfile(profile, models)
  const hasWhitelist = availableModels != null
  let modelList = models ?? modelsFor(hasWhitelist ? 'all' : profile)
  validateModels(modelList)
  let whitelistSummary = null
  if (hasWhitelist) {
    const filtered = filterModelsByWhitelist(modelList, availableModels)
    modelList = filtered.models
    whitelistSummary = filtered.summary
  }
  const cal = resolveCalibration(calibration, calibrationLogPath, minCalibrationSamples)
  const shift = active ? limits.qualityShift : 0
  const ranked = rankModels(p, modelList, preset, cal, shift)
  const before = p.effort.beforeHold === p.effort.value ? null : rankModels({
    ...p, effort: { ...p.effort, value: p.effort.beforeHold },
  }, modelList, preset, cal, shift)
  let simulation, states, costForecast = null, budgetGuardApplied = false
  if (enabled) {
    const input = context?.goal && context.goal !== prompt ? context.goal + '\n' + (prompt ?? '') : prompt
    const plan = trajectory(p, input, limits)
    simulation = simulateRanking(ranked.ranking, modelList, plan, limits)
    costForecast = forecastAgenticSessionCost({
      profile: p, prompt, context, ranking: ranked.ranking, modelList, calibration: cal, limits, vnext,
    })
    const allowBudgetGuard = active && vnext?.budgetCostGuard === true && !pinned
    const costIntegration = integrateAgenticSessionCost(simulation, ranked.ranking, costForecast, limits, {
      applyGuard: allowBudgetGuard,
    })
    budgetGuardApplied = costIntegration.appliedGuard
    states = evaluateHealth(modelList, guard)
    for (const item of simulation.candidates) item.health = states.get(item.id)
    if (active) {
      const penalties = new Map(simulation.candidates.map(item => [item.id, item]))
      for (const list of [ranked.ranking, before?.ranking ?? []]) {
        for (const candidate of list) {
          const point = penalties.get(candidate.id)
          const delta = -point.physicsPenalty
          if (delta) {
            candidate.total = Math.round((candidate.total + delta) * 1000) / 1000
            candidate.penalties.push({ reason: 'session_physics', delta })
          }
          candidate.physicsKnown = point.physicsKnown
          candidate.isParetoOptimal = point.isParetoOptimal
          candidate.dominatedBy = point.dominatedBy
        }
        list.sort((a, b) => b.total - a.total)
      }
    }
  }
  if (active && !pinned && preset === 'balanced' && p.taskType.value === 'code' && p.effort.value === 'high') {
    const utility = applyRepairUtility({
      mode, preset, pinned, profile: p, prompt, context,
      ranking: ranked.ranking, modelList, simulation, states, vnext,
    })
    if (utility.applied) {
      simulation.repairUtility = utility.summary
    } else {
      if (utility.conflicts) simulation.repairUtility = utility.summary
      const risk = repairRisk(context?.goal ?? String(prompt ?? ''), p.stakes)
      const repair = preferRepairQuality(ranked.ranking, risk, PRESET_WEIGHTS.balanced.q + shift)
      if (repair) simulation.repair = repair
    }
  }
  const preHold = selected((before ?? ranked).ranking[0], p.effort.beforeHold)
  const { ranking, gate } = applyHold(p, ranked.ranking, preHold)
  // Protect the actual legacy tier, which can exceed the minimum required by HOLD.
  if (active && ranking.length && (p.stakes !== 'low' || p.hold || p.effort.value === 'max' ||
      p.requirements.maxEstimatedUsd !== null || p.requirements.tools.length || p.modalities.length || p.needsLongContext)) {
    const reference = legacy ?? decide(prompt, { profile, preset, models, availableModels, context, calibration: cal, mode: 'off' })
    const floor = reference.recommendation?.tier
    simulation.safetyFloor = floor ?? null
    if (TIER_LEVEL.get(ranking[0].tier) < TIER_LEVEL.get(floor)) {
      const index = ranking.findIndex(item => TIER_LEVEL.get(item.tier) >= TIER_LEVEL.get(floor))
      if (index > 0) {
        ranking.unshift(...ranking.splice(index, 1))
        gate.after = selected(ranking[0], p.effort.value)
        gate.tierRaised = TIER_LEVEL.get(gate.after.tier) > TIER_LEVEL.get(gate.before?.tier)
        gate.apiParamsChanged = JSON.stringify(gate.before?.apiParams) !== JSON.stringify(gate.after.apiParams)
        gate.explanation = '保持原策略的安全档位 ' + floor
      }
    }
  }
  const alternative = enabled ? healthAlternative(ranking, states) : null
  if (alternative) {
    const from = ranking[0]
    const reason = [states.get(from.id).model, states.get(from.id).provider].some(item => item.state === 'OPEN')
      ? 'circuit_open' : 'health_degraded'
    simulation.healthSwitch = { from: from.id, to: alternative.id, reason, applied: active }
    if (active) {
      ranking.splice(ranking.indexOf(alternative), 1)
      ranking.unshift(alternative)
      gate.after = selected(alternative, p.effort.value)
      gate.apiParamsChanged = JSON.stringify(gate.before?.apiParams) !== JSON.stringify(gate.after.apiParams)
      gate.explanation = [gate.explanation, '新会话同档健康备选 ' + alternative.id].filter(Boolean).join('。')
    }
  }
  const top = ranking[0]
  if (enabled && costForecast?.status === 'active') {
    const budgetGuard = summarizeBudgetGuard(costForecast, ranking, { appliedGuard: budgetGuardApplied })
    if (budgetGuard) simulation.budgetGuard = budgetGuard
  }
  const missingFields = p.requirements.budgetMissingFields
  const empty = !String(prompt ?? '').trim() && !context?.goal && !context?.taskType
  const degraded = Boolean(empty || CATALOG.degraded || cal?.unavailable || whitelistSummary?.fallbackCount ||
    (enabled && (p.workspaceRadar?.degraded || guard?.degraded || simulation.candidates.some(item => !item.physicsKnown))))
  const score = Number.isFinite(guard?.score) ? Math.min(1, Math.max(0, guard.score)) : 0
  const advice = enabled ? escalationAdvice(top, ranking, states, score) : null
  return {
    ...(enabled ? { vnext: {
      mode: active ? 'active' : 'shadow', ...simulation, limits, degraded, thrashingScore: score,
      ...(typeof guard?.workspaceHash === 'string' && /^[a-f0-9]{32}$/.test(guard.workspaceHash) ? { workspaceHash: guard.workspaceHash } : {}),
    }, escalationAdvice: advice } : {}),
    ...(degraded ? { degraded: true } : {}),
    profile: p,
    preset,
    effectivePreset: p.effort.value === 'max' ? 'quality' : preset,
    modelProfile: whitelistSummary ? 'client-whitelist' : publicLabel(profile, 'custom'),
    policyVersion: POLICY_VERSION,
    routeId: null,
    recommendation: top ? {
      model: top.id,
      clientModelId: top.clientModelId ?? top.apiModel ?? top.id,
      catalogMatch: top.catalogMatch ?? 'exact',
      apiModel: top.apiModel ?? top.id,
      apiProtocol: top.apiProtocol ?? null,
      modelName: top.name,
      provider: top.provider,
      tier: top.tier,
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
      ...(simulation?.repair ? { repair: simulation.repair } : {}),
      ...(simulation?.repairUtility ? { repairUtility: simulation.repairUtility } : {}),
      constraints: missingFields.length ? { status: 'incomplete', missingFields }
        : { status: top ? 'satisfied' : 'no_eligible_models' },
      ...(whitelistSummary ? { whitelist: whitelistSummary } : {}),
    },
  }
}

// A pin is immutable for its lifetime. Even a forced recalculation is advisory.
export function routeWithLock(prompt, options = {}, lockStore = null) {
  const { sessionId = null, lock = false, forceReRoute = false, availableModels = null, ...opts } = options
  const id = sessionId ?? (lock ? 'default' : null)
  if (!lockStore || !id) return decide(prompt, options)
  const existing = lockStore.get(id)
  const whitelist = availableModels ?? existing?.availableModels ?? null
  const report = decide(prompt, { ...opts, availableModels: whitelist, [PINNED]: Boolean(existing) })
  if (!existing) {
    if ((lock || report.vnext?.mode === 'active') && report.recommendation) {
      const pinned = lockStore.pin(id, { ...report.recommendation, availableModels: whitelist, source: 'route' })
      if (pinned.clientModelId !== report.recommendation.clientModelId || pinned.effort !== report.recommendation.effort ||
          pinned.model !== report.recommendation.model || pinned.endpointHash !== endpointKey(report.recommendation)) {
        return routeWithLock(prompt, options, lockStore)
      }
      report.lock = lockInfo(pinned, 'pinned')
    }
    if (lockStore.degraded) {
      report.degraded = true
      if (report.vnext) report.vnext.degraded = true
      if (report.lock) Object.assign(report.lock, { persisted: false, locked: false, status: 'unavailable' })
      if (report.vnext) report.vnext.advisoryOnly = true
    }
    return report
  }

  const pool = opts.models ?? modelsFor('all')
  const [model] = filterModelsByWhitelist(pool, [existing.clientModelId]).models
  const requirements = report.profile.requirements
  const reasons = whitelist && !whitelist.includes(existing.clientModelId)
    ? ['已锁定模型不在当前客户端模型白名单中']
    : checkModel(model, requirements, estimatedCost(model, requirements))
  if (existing.model !== model.id || (existing.endpointHash && existing.endpointHash !== endpointKey(model))) {
    reasons.push('已锁定模型的端点映射发生变化')
  }
  const conflict = reasons.length > 0
  const states = evaluateHealth(pool.concat(report.ranking), opts.guard)
  const score = report.vnext?.thrashingScore ?? 0
  const reason = conflict ? 'constraint_conflict' : forceReRoute ? 'reroute_requested' : undefined
  report.escalationAdvice = escalationAdvice(existing, report.ranking, states, score, reason)
  if (!report.escalationAdvice && states.get(existing.model)?.unhealthy) {
    const sameTier = report.ranking.filter(item => item.tier === existing.tier)
    report.escalationAdvice = escalationAdvice(existing, sameTier, states, score, 'health_degraded')
  }
  if (report.vnext) {
    if (report.vnext.healthSwitch) report.vnext.healthSwitch.applied = false
    report.vnext.lockHealth = states.get(existing.model)
    report.vnext.advisoryOnly = true
  }
  report.recommendation = conflict ? null : {
    model: existing.model, clientModelId: existing.clientModelId, catalogMatch: existing.catalogMatch ?? model.catalogMatch,
    apiModel: existing.apiModel ?? model.apiModel ?? existing.model, apiProtocol: existing.apiProtocol ?? model.apiProtocol ?? null,
    modelName: publicLabel(existing.modelName ?? model.name, existing.model), provider: existing.provider ?? model.provider ?? null,
    tier: existing.tier, effort: existing.effort, apiParams: existing.apiParams ?? apiParamsFor(model, existing.effort),
    score: null, scoreKind: 'locked', calibration: 'uncalibrated',
    thinkingNote: '沿用已锁定的模型与思考档位',
    successProbability: { value: null, status: 'uncalibrated' },
  }
  if (lockStore.degraded || model.catalogMatch === 'fallback') {
    report.degraded = true
    if (report.vnext) report.vnext.degraded = true
  }
  report.ranking = []
  report.filteredOut = conflict ? [{ id: existing.model, clientModelId: existing.clientModelId, reasons, why: reasons.join('；') }] : []
  report.policy.rule = '模型与思考档位已锁定，变更仅适用于新会话。'
  report.policy.gate = { triggered: conflict, action: 'locked', explanation: conflict ? '硬约束冲突，请新开会话' : '沿用已锁定模型' }
  report.policy.constraints = conflict ? { status: 'constraint_conflict' } : { status: 'satisfied' }
  report.lock = lockInfo(existing, conflict ? 'constraint_conflict' : 'locked', reasons.join('；') || null)
  return report
}

function lockInfo(entry, status, brokenReason = null) {
  const { sessionId, clientModelId, effort, lockedAt, source } = entry
  return { status, locked: true, sessionId, clientModelId, effort, lockedAt, source, brokenReason }
}

// Only trusted host settings may select a workspace or state directory. No path from a prompt or MCP argument.
export async function routeOnline(prompt, options = {}, lockStore = null, { explain = false } = {}) {
  const { cwd, logPath, vnext, mode = vnext?.mode } = options
  const online = mode === 'active' || mode === 'shadow'
  let context = options.context, guard, radar, legacy
  if (online && vnext?.radar !== false && context?.workspaceRadar === undefined &&
      (context === undefined || isObject(context))) {
    const timeoutMs = Number.isFinite(vnext?.timeoutMs) ? Math.min(45, vnext.timeoutMs) : 45
    const scan = { cwd, timeoutMs, structural: vnext?.structural === true, cacheMs: vnext?.cacheMs }
    radar = options.radarSource?.read(scan) ?? scanWorkspace(scan)
    if (mode === 'active' && !lockStore && !options.calibrationLogPath) legacy = decide(prompt, { ...options, mode: 'off' })
  }
  if (online && vnext?.guard !== false) {
    try {
      guard = prepareGuard(context?.goal ?? prompt, { cwd, logPath, readOnly: explain || mode !== 'active' })
    } catch { guard = { degraded: true } }
  }
  if (radar) context = { ...context, workspaceRadar: await radar }
  const store = explain && (!options.sessionId || !lockStore?.get(options.sessionId)) ? null : lockStore
  const report = routeWithLock(prompt, { ...options, context, guard, [REFERENCE]: legacy }, store)
  if (guard?.remember && !explain) {
    const health = report.vnext?.candidates.find(item => item.id === report.recommendation?.model)?.health
    guard.remember(report.recommendation, health, report.lock?.status === 'locked')
    if (guard.degraded) report.degraded = report.vnext.degraded = true
  }
  return explain ? explainReport(report) : report
}

/**
 * Explicitly pin a session to a specific model (validated against optional availableModels).
 */
export function pinModelForSession(lockStore, {
  sessionId = 'default',
  model,
  effort = 'high',
  availableModels = null,
  models = null,
} = {}) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw new TypeError('sessionId must be a non-empty string')
  if (typeof model !== 'string' || !model.trim()) throw new TypeError('model must be a non-empty string')
  if (!['low', 'medium', 'high', 'max'].includes(effort)) throw new TypeError('effort must be low, medium, high, or max')
  if (availableModels !== null && availableModels !== undefined) {
    if (!Array.isArray(availableModels) || availableModels.length === 0 || !availableModels.every(modelIdentifier)) {
      throw new TypeError('availableModels must be a non-empty array of model IDs')
    }
    if (!availableModels.includes(model.trim())) {
      throw new TypeError('model is not in availableModels')
    }
  }
  const basePool = models ?? modelsFor('all')
  const [resolved] = filterModelsByWhitelist(basePool, [model.trim()]).models
  return lockStore.pin(sessionId.trim(), {
    model: resolved.id,
    clientModelId: resolved.clientModelId,
    apiModel: resolved.apiModel ?? resolved.id,
    apiProtocol: resolved.apiProtocol ?? null,
    modelName: publicLabel(resolved.name, resolved.id),
    provider: resolved.provider ?? null,
    tier: resolved.tier ?? 'pro',
    effort,
    apiParams: apiParamsFor(resolved, effort),
    catalogMatch: resolved.catalogMatch,
    availableModels: availableModels ?? null,
    source: 'manual_pin',
  })
}

export function explainRoute(prompt, options = {}) {
  return explainReport(decide(prompt, options))
}

function explainReport(report) {
  const p = report.profile
  return {
    ...(report.vnext ? { vnext: report.vnext } : {}),
    ...(report.degraded ? { degraded: true } : {}),
    ...(report.lock ? { lock: report.lock } : {}),
    ...(report.escalationAdvice ? { escalationAdvice: report.escalationAdvice } : {}),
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
      ...(p.workspaceRadar ? { workspaceRadar: p.workspaceRadar } : {}),
      evidence: [...p.taskType.evidence, ...p.complexity.evidence, ...p.failureImpact.evidence],
    },
    winner: report.recommendation ? {
      model: report.recommendation.model,
      clientModelId: report.recommendation.clientModelId,
      catalogMatch: report.recommendation.catalogMatch,
      provider: report.recommendation.provider,
      effort: report.recommendation.effort,
      score: report.recommendation.score,
      scoreKind: report.recommendation.scoreKind,
      apiParams: report.recommendation.apiParams,
      successProbability: report.recommendation.successProbability,
    } : null,
    holdGate: report.policy.gate,
    constraints: report.policy.constraints,
    ...(report.policy.whitelist ? { whitelist: report.policy.whitelist } : {}),
    candidates: report.ranking.map((item, idx) => ({
      rank: idx + 1,
      id: item.id,
      clientModelId: item.clientModelId,
      catalogMatch: item.catalogMatch,
      provider: item.provider,
      tier: item.tier,
      total: item.total,
      quality: item.quality,
      costScore: item.costScore,
      speedScore: item.speedScore,
      calibrationDelta: item.calibrationDelta,
      ...(item.repairQuality ? { repairQuality: item.repairQuality } : {}),
      ...(item.repairUtility ? { repairUtility: item.repairUtility } : {}),
      ...(report.vnext ? { physics: report.vnext.candidates.find(p => p.id === item.id) } : {}),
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
  if (r.policy.repair) {
    const { ratio, minimum, eligible } = r.policy.repair
    lines.push(`修复任务优先考虑质量分达到最佳候选 ${ratio * 100}% 的模型，本次门槛为 ${minimum} 分，共 ${eligible} 个候选达到要求。`)
  }
  if (r.policy.repairUtility?.applied) {
    const u = r.policy.repairUtility
    lines.push(`修复效用模型（${u.evidenceTier}，${u.featureSchema}，λ=${u.lambdaUsd}）首选 ${u.winner}（相对基准 ${u.reference} 净效用 ${u.winnerUtility}）。`)
  }
  const budget = r.vnext?.budgetGuard
  if (budget?.status === 'active') {
    const percent = probability => (probability * 100).toFixed(1) + '%'
    const scope = r.vnext.mode === 'shadow' ? '影子预测' : budget.advisoryOnly ? '仅提示' : '已参与排序'
    lines.push(`会话预算（${scope}）：${budget.model} ｜ 校准 ${budget.calibrationTier} ｜ 风险 ${budget.riskLevel}` +
      ` ｜ 中位 $${budget.predictedP50Usd} / 均值 $${budget.predictedMeanUsd} / P90 $${budget.predictedP90Usd}` +
      ` ｜ 上限 $${budget.budgetLimitUsd}，超支概率 ${percent(budget.overrunProbability)} ｜ 形态乘子 ×${budget.promptCostMultiplier}`)
    const alt = budget.lowerCostAlternative
    if (alt) lines.push(`  超支风险更低的备选：${alt.model}（均值 $${alt.predictedMeanUsd}，超支概率 ${percent(alt.overrunProbability)}）`)
  }
  if (r.lock?.locked) lines.push(`会话锁：${r.lock.status}（session=${r.lock.sessionId} → ${r.lock.clientModelId} / ${r.lock.effort}${r.lock.brokenReason ? `；破锁原因：${r.lock.brokenReason}` : ''}）`)
  if (r.policy.hold) lines.push(holdText(r))
  if (r.escalationAdvice) lines.push('建议新开会话，当前会话保持锁定。' + (r.escalationAdvice.recommendedNextModel ?? '暂无可行备选'))
  if (r.vnext?.healthSwitch?.applied) lines.push('新会话同档健康备选 ' + r.vnext.healthSwitch.to)
  if (r.recommendation) {
    const rec = r.recommendation
    const scoreLabel = rec.scoreKind === 'locked' ? '会话锁定' : rec.scoreKind === 'calibrated' ? '经验贝叶斯校准分' : '启发式综合分'
    lines.push('', `★ 首选：${rec.modelName}（${scoreLabel}${rec.score !== null ? ` ${rec.score}` : ''}）`)
    if (rec.successProbability?.status === 'calibrated') {
      const sp = rec.successProbability
      lines.push(`  历史观测后验成功率：${(sp.value * 100).toFixed(1)}%（正态近似 95% 区间 ${(sp.lower95 * 100).toFixed(1)}%–${(sp.upper95 * 100).toFixed(1)}%，n=${sp.samples}）`)
    }
    lines.push(`  调用参数：${JSON.stringify(rec.apiParams)}  ${rec.thinkingNote}`)
    if (r.ranking.length) {
      lines.push('', '候选排行：')
      for (const [i, m] of r.ranking.entries()) {
        const calNote = m.calibrationDelta ? ` / 校准 ${m.calibrationDelta > 0 ? '+' : ''}${m.calibrationDelta}` : ''
        lines.push(`  ${i + 1}. ${m.name}  总分 ${m.total}（契合 ${m.quality} / 省钱 ${m.costScore} / 速度 ${m.speedScore}${calNote}）`)
        if (m.reasons.length) lines.push(`     ✓ ${m.reasons.join('；')}`)
        if (m.risks.length) lines.push(`     ! ${m.risks.join('；')}`)
      }
    }
  } else {
    lines.push('! 没有满足硬约束的候选')
  }
  if (r.filteredOut.length) lines.push(`已过滤：${r.filteredOut.map(f => `${f.id}（${f.why}）`).join('、')}`)
  if (r.routeId) lines.push(`routeId：${r.routeId}`)
  if (r.recording?.status === 'failed') lines.push(r.recording.reason)
  return lines.join('\n')
}

function formatClientsReport(rows, totalSupported = rows.length) {
  const lines = ['AI 客户端检测结果（只读，不读取任何密钥/env）：']
  for (const r of rows) {
    const installTag = r.installed ? '已检测' : '未安装'
    const mcpTag = !r.valid ? '配置损坏' : r.registered ? `已接入(profile=${r.configuredProfile ?? 'auto'})` : '未接入'
    const modelsNote = r.declaredModels?.length ? ` 已声明模型=[${r.declaredModels.join(',')}]` : ''
    const scopeNote = r.supportedInScope ? (r.configPath ?? '-') : `不支持 ${r.scope} 级`
    lines.push(`  - ${r.id.padEnd(15)} ${r.name.padEnd(20)} [${installTag}] [${mcpTag}] 推荐库=${r.inferredProfile} 已有MCP=${r.existingServersCount}${modelsNote}  ${scopeNote}`)
  }
  lines.push(`汇总：支持 ${totalSupported} 款，本机检测到 ${rows.filter(r => r.installed).length} 款，已接入 ${rows.filter(r => r.registered).length} 款。`)
  return lines.join('\n')
}

function formatSyncReport(results, label) {
  if (!results.length) return `未发现需要${label}的目标客户端。可先运行 router.mjs clients 查看状态，或通过 --clients 指定。`
  return results.map(r => {
    const icon = r.status === 'error' ? '✗' : ['skipped', 'not_found', 'not_registered'].includes(r.status) ? '-' : '✓'
    const detail = r.reason ? `（${r.reason}）` : r.profile ? `（profile=${r.profile}${r.backupPath ? '，已备份 .bak' : ''}）` : ''
    return `${icon} [${r.status}] ${r.name} (${r.id}) → ${r.configPath ?? '-'}${detail}`
  }).join('\n')
}

function parseClientFilter(raw) {
  if (!raw) return undefined
  const list = raw.split(',').map(s => s.trim()).filter(Boolean)
  for (const id of list) {
    if (!SUPPORTED_CLIENT_IDS.includes(id)) {
      throw new TypeError(`Unknown client. Supported: ${SUPPORTED_CLIENT_IDS.join(', ')}`)
    }
  }
  return list
}

function parseAllowedModels(raw) {
  if (!raw) return null
  const list = raw.split(',').map(s => s.trim()).filter(Boolean)
  if (!list.length) throw new TypeError('--allowed-models must contain at least one model ID')
  return list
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
    if (['json', 'shadow', 'record', 'calibrate', 'dry-run', 'installed-only', 'lock', 'force-reroute', 'restore-backup', 'refresh', 'no-neural', 'discover-models', 'warmup-neural'].includes(key)) args[key] = true
    else if (['mode', 'profile', 'preset', 'config', 'context', 'log', 'days', 'since', 'rotate', 'clients', 'client', 'scope', 'project-dir', 'allowed-models', 'session', 'lock-file', 'model', 'effort', 'upstream', 'protocol', 'port', 'routing-mode', 'route-when', 'auto-aliases', 'aa-url', 'aa-cache', 'aa-channel', 'neural-mode', 'neural-url', 'neural-weight'].includes(key)) {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new TypeError(`Missing value for --${key}`)
      args[key] = argv[++i]
    } else throw new TypeError('Unknown option')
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
  if (config.models != null) {
    validateModels(config.models)
    config.models = config.models.map(configModel)
  }
  if (config.profile !== undefined) {
    validateProfile(config.profile, config.models)
    config.profile = publicLabel(config.profile, 'custom')
  }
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
  const key = args.session ?? payload.session_id ?? payload.sessionId
  const sessionId = typeof key === 'string' && key.trim() ? key.trim() : undefined
  const store = args.lock || sessionId ? new SessionLockStore(args['lock-file'] ?? defaultSessionLockPath()) : null
  const r = maybeRecord(await routeOnline(prompt, { ...options, context, sessionId, lock: Boolean(args.lock) }, store), args, 'hook')
  if (args.shadow) return writeExit('{}')
  if (r.lock?.status === 'constraint_conflict' || r.lock?.status === 'unavailable') {
    return writeExit(JSON.stringify({ hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit', additionalContext: '[model-router] 会话锁不可用或约束冲突。请保留当前模型，建议新开会话。',
    } }))
  }
  if (!r.recommendation) return writeExit('{}')
  const rec = r.recommendation
  const calTag = rec.scoreKind === 'calibrated' ? '已校准' : '未校准'
  const detail = `[model-router] 任务=${r.profile.taskType.value}（${calTag}） 复杂度=${r.profile.complexity.value}/100` +
    ` → 推荐模型 ${rec.modelName}，思考建议 ${rec.effort.toUpperCase()}（调用参数 ${JSON.stringify(rec.apiParams)}）。` +
    (r.policy.hold ? holdText(r) + '。' : '') + (r.routeId ? `routeId=${r.routeId}。` : '')
  writeExit(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: detail + '此建议仅适用于新会话，当前会话请保持原模型。' },
  }))
}

async function main() {
  const argv = process.argv.slice(2)
  let cmd = argv[0]
  try {
    const args = parseArgs(argv)
    cmd = args._.shift() ?? 'decide'
    if (cmd === 'lock-client' || cmd === 'unlock-client') {
      const target = (args._[0] || '').trim().toLowerCase()
      if (target !== 'codex') {
        throw new TypeError('Currently supported zero-context config lock target: codex (for Antigravity, pin model in UI or route via lock-proxy)')
      }
      const scope = args.scope ?? 'global'
      if (scope !== 'global' && scope !== 'project') throw new TypeError('--scope must be global or project')
      const projectDir = args['project-dir'] ? resolve(args['project-dir']) : process.cwd()
      if (cmd === 'lock-client') {
        const res = publicClientResult(lockCodexConfig({
          model: args.model,
          effort: args.effort ?? 'high',
          scope,
          projectDir,
          dryRun: Boolean(args['dry-run']),
        }))
        if (args.json) return writeExit(JSON.stringify(res, null, 2))
        if (res.status === 'would_lock') {
          return writeExit(`[would_lock] Codex 模型锁定预览（未写入）\nmodel: ${res.previousModel ?? '未设置'} → ${res.model}\nmodel_reasoning_effort: ${res.previousEffort ?? '未设置'} → ${res.effort}\n${res.configPath}`)
        }
        return writeExit(`✓ [${res.status}] Codex 已零上下文锁定 model=${res.model}，effort=${res.effort} → ${res.configPath}${res.backupPath ? '（已备份 .bak）' : ''}`)
      }
      const res = publicClientResult(unlockCodexConfig({
        restoreBackup: Boolean(args['restore-backup']),
        scope,
        projectDir,
        dryRun: Boolean(args['dry-run']),
      }))
      const msg = args.json
        ? JSON.stringify(res, null, 2)
        : `✓ [${res.status}] Codex 锁定已解除 → ${res.configPath}`
      return writeExit(msg)
    }
    if (cmd === 'lock-proxy') {
      const port = args.port !== undefined ? Number(args.port) : 8787
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError('--port must be an integer between 0 and 65535')
      const proxy = createLockProxy({
        upstream: args.upstream,
        model: args.model,
        effort: args.effort ?? 'high',
        protocol: args.protocol ?? 'auto',
        host: '127.0.0.1',
        port,
      })
      const info = await proxy.listen()
      process.stdout.write(
        args.json
          ? JSON.stringify(info, null, 2) + '\n'
          : `✓ 零上下文强锁代理已启动：${info.url}\n  锁定模型：${info.model} ｜ 思考档位：${info.effort} ｜ 协议：${info.protocol}\n  状态查询：GET ${info.url}/__amr/status（不记录任何密钥或提示词）\n`
      )
      await new Promise((resolveStop) => {
        const shutdown = () => proxy.close().then(resolveStop)
        process.once('SIGINT', shutdown)
        process.once('SIGTERM', shutdown)
      })
      return process.exit(0)
    }
    if (cmd === 'auto-proxy') {
      const port = args.port !== undefined ? Number(args.port) : 8787
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError('--port must be an integer between 0 and 65535')
      const neuralWeight = args['neural-weight'] !== undefined ? Number(args['neural-weight']) : 0.65
      const neuralMode = args['no-neural'] ? 'off' : (args['neural-mode'] ?? 'auto')
      const autoAliases = args['auto-aliases']
        ? args['auto-aliases'].split(',').map(s => s.trim()).filter(Boolean)
        : undefined
      const proxy = createAutoProxy({
        upstream: args.upstream,
        host: '127.0.0.1',
        port,
        protocol: args.protocol ?? 'auto',
        routingMode: args['routing-mode'] ?? 'session-model-lock',
        routeWhen: args['route-when'] ?? 'always',
        autoAliases,
        client: args.client ?? null,
        profile: args.profile ?? null,
        availableModels: parseAllowedModels(args['allowed-models']),
        discoverModels: Boolean(args['discover-models']),
        aaChannel: args['aa-channel'] ?? 'auto',
        aaOptions: {
          customUrl: args['aa-url'] ?? process.env.AA_CUSTOM_URL ?? null,
          cachePath: args['aa-cache'] ?? undefined,
          preferChannel: args['aa-channel'] ?? 'auto',
        },
        neuralMode,
        neuralUrl: args['neural-url'] ?? process.env.AMR_NEURAL_URL ?? null,
        neuralWeight,
      })
      const info = await proxy.listen()
      const warmup = args['warmup-neural'] ? await proxy.warmupNeural() : null
      process.stdout.write(
        args.json
          ? JSON.stringify({ ...info, ...(warmup ? { neural: warmup } : {}) }, null, 2) + '\n'
          : [
              `✓ 类 Grok Auto 自动路由代理已启动：${info.url}`,
              `  策略：${info.routingMode}（首轮定模锁死，同会话后续追问仅调该模型思考强度）｜ 触发：${info.routeWhen} ｜ 协议：${info.protocol}`,
              `  平台范围：client=${info.client ?? 'auto'} ｜ profile=${info.profile}${args['allowed-models'] ? ` ｜ 白名单=${args['allowed-models']}` : ''}${args['discover-models'] ? ' ｜ 自动探测上游 /v1/models' : ''}`,
              `  状态查询：GET ${info.url}/__amr/status（不记录任何密钥或提示词）`,
              `  Codex 接入示例：codex -c model_providers.amr_auto.name="AMR Auto" -c model_providers.amr_auto.base_url="${info.url}/v1" -c model_providers.amr_auto.wire_api="responses" -c model_provider="amr_auto" -m auto`,
            ].join('\n') + '\n'
      )
      await new Promise((resolveStop) => {
        const shutdown = () => proxy.close().then(resolveStop)
        process.once('SIGINT', shutdown)
        process.once('SIGTERM', shutdown)
      })
      return process.exit(0)
    }
    if (cmd === 'sync-aa') {
      const aaClient = new AADualChannelClient({
        customUrl: args['aa-url'] ?? process.env.AA_CUSTOM_URL ?? null,
        cachePath: args['aa-cache'] ?? undefined,
        preferChannel: args['aa-channel'] ?? 'auto',
      })
      const res = await aaClient.sync({ channel: args['aa-channel'] ?? null })
      const payload = {
        ok: res.ok,
        source: res.source,
        error: res.error,
        attempts: res.attempts,
        cache: aaClient.cacheStatus(),
      }
      return writeExit(
        args.json
          ? JSON.stringify(payload, null, 2)
          : `${res.ok ? '✓' : '!'} [sync-aa] source=${res.source} models=${payload.cache.modelCount}${res.error ? ` (${res.error})` : ''}`,
        res.ok ? 0 : 1
      )
    }
    if (cmd === 'serve') {
      const port = args.port !== undefined ? Number(args.port) : 8788
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError('--port must be an integer between 0 and 65535')
      const neuralWeight = args['neural-weight'] !== undefined ? Number(args['neural-weight']) : 0.65
      const recServer = createRecommendServer({
        host: '127.0.0.1',
        port,
        aaOptions: {
          customUrl: args['aa-url'] ?? process.env.AA_CUSTOM_URL ?? null,
          cachePath: args['aa-cache'] ?? undefined,
          preferChannel: args['aa-channel'] ?? 'auto',
        },
        neuralUrl: args['no-neural'] ? null : (args['neural-url'] ?? process.env.AMR_NEURAL_URL ?? null),
        neuralWeight: Number.isFinite(neuralWeight) ? neuralWeight : 0.65,
      })
      const info = await recServer.listen()
      process.stdout.write(
        args.json
          ? JSON.stringify(info, null, 2) + '\n'
          : `✓ 五维实时模型整合与推荐 API 已启动：${info.url}\n  特征协议：${info.schema}（${info.coreDimensions.join(' / ')}）\n  端点：GET /health ｜ GET /v1/models/live ｜ POST /v1/sync ｜ POST /v1/recommend\n`
      )
      await new Promise((resolveStop) => {
        const shutdown = () => recServer.close().then(resolveStop)
        process.once('SIGINT', shutdown)
        process.once('SIGTERM', shutdown)
      })
      return process.exit(0)
    }
    if (cmd === 'clients' || cmd === 'connect' || cmd === 'disconnect') {
      const scope = args.scope ?? 'global'
      if (scope !== 'global' && scope !== 'project') throw new TypeError('--scope must be global or project')
      const clientsFilter = parseClientFilter(args.clients)
      const projectDir = args['project-dir'] ? resolve(args['project-dir']) : process.cwd()
      const routerDir = dirname(fileURLToPath(import.meta.url))
      const clientOpts = {
        scope,
        projectDir,
        clients: clientsFilter,
        profile: args.profile,
        dryRun: Boolean(args['dry-run']),
      }
      if (cmd === 'clients') {
        const rows = inspectClients(clientOpts).map(publicClientResult)
        const filtered = args['installed-only'] ? rows.filter(r => r.installed) : rows
        return writeExit(args.json ? JSON.stringify(filtered, null, 2) : formatClientsReport(filtered, rows.length))
      }
      if (cmd === 'connect') {
        const results = syncClients(routerDir, clientOpts).map(publicClientResult)
        const hasError = results.some(r => r.status === 'error')
        return writeExit(args.json ? JSON.stringify(results, null, 2) : formatSyncReport(results, '接入'), hasError ? 1 : 0)
      }
      const targets = clientsFilter ?? inspectClients(clientOpts).filter(c => c.registered).map(c => c.id)
      const results = targets.map(id => disconnectClient(id, clientOpts)).map(publicClientResult)
      const hasError = results.some(r => r.status === 'error')
      return writeExit(args.json ? JSON.stringify(results, null, 2) : formatSyncReport(results, '移除'), hasError ? 1 : 0)
    }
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
      const result = rotateFeedbackLog(args.log)
      return writeExit(JSON.stringify({ ...result, shards: result.shards.map(() => '[local]') }, null, 2))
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
    const availableModels = parseAllowedModels(args['allowed-models']) ?? config.availableModels ?? null
    if (cmd === 'models') {
      const list = availableModels
        ? filterModelsByWhitelist(models ?? modelsFor('all'), availableModels).models
        : (models ?? modelsFor(profile))
      return writeExit(JSON.stringify(list, null, 2))
    }
    if (cmd === 'policy') {
      const staleNote = isCatalogStale() ? `（提示：模型目录快照 ${CATALOG_META.updatedAt} 已超过 ${CATALOG_META.stalenessWarningDays} 天，建议更新）` : ''
      return writeExit([
        `路由策略 ${POLICY_VERSION}（模型目录快照 ${CATALOG_META.updatedAt}${staleNote}）`,
        '1. 分别识别主/次任务类型、复杂度、需求不明确程度和失败影响，支持 low/medium/high/max 四档思考建议。',
        '2. 先检查模态、工具、上下文窗口与估算预算（支持 cacheHitRate 缓存命中折算）。',
        '3. HOLD 按影响与清晰度区分“仅提思考档”或“提模型+思考档”，输出实际改动与备选限制。',
        '4. 支持客户端模型白名单与会话锁，约束失效时只建议新开会话。--mode off|shadow|active 控制扩展。',
        '5. --calibrate 启用本地反馈日志的经验贝叶斯校准；--shadow 记录影子建议；--record 生成可用于反馈的 routeId。',
        `6. 内置模型库：${availableProfiles().join(' / ')}。`,
        '7. active 模式下，balanced 预设对有故障证据的 high 档代码修复任务优先比较质量达标的模型。shadow 仅展示预测。',
        '8. 代码修复任务基于 B7 形态与实测反馈预测会话预算超支风险，默认仅提示（advisoryOnly），不改变默认排序。',
      ].join('\n'))
    }

    const context = args.context ? readJsonFile(args.context, '--context') : undefined
    const calibrationLogPath = args.calibrate ? (args.log ?? feedbackLogPath()) : null
    const mode = args.shadow ? 'shadow' : args.mode ?? config.vnext?.mode
    if (mode !== undefined && !['off', 'shadow', 'active'].includes(mode)) throw new TypeError('Invalid --mode')
    const options = { profile, preset, models, availableModels, context, calibrationLogPath,
      mode, vnext: config.vnext, cwd: args['project-dir'], logPath: args.log }
    if (cmd === 'hook') return await runHook(args, options)
    const useSessionLock = Boolean(args.session || args.lock)
    const lockStore = useSessionLock ? new SessionLockStore(args['lock-file'] ?? defaultSessionLockPath()) : null
    if (cmd === 'explain') {
      let prompt = args._.join(' ')
      if (!prompt && !process.stdin.isTTY) prompt = (await readStdin()).trim()
      const explanation = await routeOnline(prompt, { ...options, sessionId: args.session }, lockStore, { explain: true })
      return writeExit(JSON.stringify(explanation, null, 2))
    }
    if (cmd !== 'decide') throw new TypeError('Use decide, explain, models, policy, stats, rotate-log, clients, connect, disconnect, lock-client, unlock-client, lock-proxy, auto-proxy, sync-aa, serve, hook or feedback')
    let prompt = args._.join(' ')
    if (!prompt && !process.stdin.isTTY) prompt = (await readStdin()).trim()
    const decision = await routeOnline(prompt, {
      ...options, sessionId: args.session, lock: Boolean(args.lock), forceReRoute: Boolean(args['force-reroute']),
    }, lockStore)
    const r = maybeRecord(decision, args, 'cli')
    if (args.shadow) {
      if (r.recording.status === 'failed') throw new Error(r.recording.reason)
      return writeExit(`[shadow] 已记录 routeId=${r.routeId}`)
    }
    writeExit(args.json ? JSON.stringify(r, null, 2) : formatReport(r))
  } catch (error) {
    if (cmd === 'hook') return writeExit('{}')
    process.stderr.write(`[model-router] ${error.code ? 'Local operation failed' : error.message}\n`, () => process.exit(1))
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
