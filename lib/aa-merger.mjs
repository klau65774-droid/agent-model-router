// Artificial Analysis live catalog merger + canonical (Model x Effort) candidate expansion
// Organized around the 5 Core Dimensions (`aa-5dim-v1`, 26-d feature vector):
//   1. specs             [0..4]   (5 features): contextK, vision, video, openWeights, regionCn
//   2. intelligence      [5..10]  (6 features): intel, coding, agentic, reasoning, writing, chinese
//   3. performance       [11..15] (5 features): speedTps, ttft, timePerTask, effort, isReasoning
//   4. economics         [16..20] (5 features): priceIn, priceOut, priceCached, effTaskCost, valuePrior
//   5. safetyReliability [21..25] (5 features): reliability, consistency, safetyPassPrior, freshness, tier
// Zero external dependencies.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MODEL_FEATURE_SCHEMA = 'aa-5dim-v1'
export const MODEL_FEATURE_DIM = 26
export const PREF_FEATURE_DIM = 8

export const CORE_DIMENSIONS = Object.freeze([
  'specs',
  'intelligence',
  'performance',
  'economics',
  'safetyReliability',
])

export const DIMENSION_FEATURE_SLICES = Object.freeze({
  specs: [0, 5],
  intelligence: [5, 11],
  performance: [11, 16],
  economics: [16, 21],
  safetyReliability: [21, 26],
})

export const MODEL_FEATURE_NAMES = Object.freeze([
  // 1. 基础规格 (specs, 5)
  'logContextK',
  'hasVision',
  'hasVideo',
  'isOpenWeights',
  'isCnRegion',
  // 2. 智能能力 (intelligence, 6)
  'intelligenceNorm',
  'codingNorm',
  'agenticNorm',
  'reasoningNorm',
  'writingNorm',
  'chineseNorm',
  // 3. 推理性能 (performance, 5)
  'logSpeedTps',
  'logTtftSec',
  'logTimePerTask',
  'effortScalar',
  'isReasoningModel',
  // 4. 成本经济性 (economics, 5)
  'logPriceIn',
  'logPriceOut',
  'logPriceCached',
  'logEffTaskCost',
  'valueRatioPrior',
  // 5. 安全与可靠性 (safetyReliability, 5)
  'reliabilityNorm',
  'consistencyNorm',
  'safetyHeadroomNorm',
  'freshnessNorm',
  'tierScalar',
])

export const PREF_FEATURE_NAMES = Object.freeze([
  'wSpecs',
  'wIntelligence',
  'wPerformance',
  'wEconomics',
  'wSafety',
  'safetyFloor',
  'needVision',
  'preferCn',
])

const EFFORT_SCALAR = { low: 0.15, medium: 0.45, high: 0.75, xhigh: 0.90, max: 1.0 }
const EFFORT_COST_MULT = { low: 1.0, medium: 1.35, high: 1.85, xhigh: 2.45, max: 3.10 }
const EFFORT_TIME_MULT = { low: 1.0, medium: 1.45, high: 2.10, xhigh: 2.90, max: 3.80 }
const EFFORT_QUAL_DELTA = { low: -0.055, medium: -0.015, high: 0.015, xhigh: 0.032, max: 0.045 }
const TIER_SCALAR = { flagship: 1.0, balanced: 0.65, lite: 0.30 }

const CN_PROVIDERS = new Set(['kimi', 'deepseek', 'qwen', 'glm', 'minimax', 'doubao', 'zhipu', 'moonshot', 'alibaba', 'bytedance', 'baidu', 'stepfun', 'tencent', '01ai', 'baichuan'])

let _cachedCatalog = null
export function loadLocalCatalogAll() {
  if (_cachedCatalog) return _cachedCatalog
  const here = dirname(fileURLToPath(import.meta.url))
  const raw = JSON.parse(readFileSync(join(here, '..', 'models', 'catalog.json'), 'utf8'))
  const out = []
  const seen = new Set()
  for (const list of Object.values(raw.profiles || {})) {
    if (!Array.isArray(list)) continue
    for (const m of list) {
      if (!m || !m.id || seen.has(m.id)) continue
      seen.add(m.id)
      out.push(m)
    }
  }
  _cachedCatalog = {
    updatedAt: raw.updatedAt ?? null,
    models: out,
  }
  return _cachedCatalog
}

export function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo
  return v < lo ? lo : v > hi ? hi : v
}

export function canonicalKey(raw = '') {
  return String(raw)
    .toLowerCase()
    .replace(/\((?:minimal|low|medium|med|high|xhigh|extra[\s-]*high|max|adaptive|reasoning|non-reasoning|thinking)\)/gi, '')
    .replace(/\b(?:minimal|low|medium|high|xhigh|max|adaptive|non-reasoning)\b/gi, '')
    .replace(/[^a-z0-9]+/g, '')
}

export function inferFamilyKey(name = '', id = '') {
  const base = String(name || id)
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/\b(?:minimal|low|medium|high|xhigh|max|adaptive|thinking|reasoning|non-reasoning|highspeed|turbo|fast|preview|latest)\b/g, '')
    .replace(/[^a-z0-9.]+/g, ' ')
    .trim()
  const parts = base.split(/\s+/).filter(Boolean)
  if (parts.length >= 2) return `${parts[0]}-${parts[1]}`
  return parts[0] || canonicalKey(id) || 'unknown'
}

export function inferProvider(creator = '', name = '', slug = '') {
  const text = `${creator} ${name} ${slug}`.toLowerCase()
  if (/anthropic|claude/.test(text)) return 'claude'
  if (/openai|gpt-|o[134]-|codex/.test(text)) return 'openai'
  if (/google|gemini|gemma/.test(text)) return 'gemini'
  if (/xai|x\.ai|grok/.test(text)) return 'xai'
  if (/moonshot|kimi/.test(text)) return 'kimi'
  if (/deepseek/.test(text)) return 'deepseek'
  if (/alibaba|qwen|qwq/.test(text)) return 'qwen'
  if (/zhipu|z\.ai|glm/.test(text)) return 'glm'
  if (/minimax/.test(text)) return 'minimax'
  if (/bytedance|doubao|seed/.test(text)) return 'doubao'
  if (/meta|llama/.test(text)) return 'meta'
  if (/mistral|mixtral|codestral|devstral/.test(text)) return 'mistral'
  if (/cohere|command/.test(text)) return 'cohere'
  if (/amazon|nova/.test(text)) return 'amazon'
  if (/nvidia|nemotron/.test(text)) return 'nvidia'
  const first = String(creator || '').toLowerCase().replace(/[^a-z0-9]+/g, '')
  return first || 'other'
}

function inferRegion(provider, existing = null) {
  if (existing === 'cn' || existing === 'us') return existing
  return CN_PROVIDERS.has(provider) ? 'cn' : 'us'
}

function inferTier(intelligence01, priceOut, name = '') {
  const n = String(name).toLowerCase()
  if (/(?:^|[\s\-_/])(?:mini|nano|lite|flash-lite|haiku|small|tiny|2b|3b|4b|7b|8b)(?:$|[\s\-_/])/.test(n)) return 'lite'
  if (intelligence01 >= 0.72 || (priceOut !== null && priceOut >= 10)) return 'flagship'
  if (intelligence01 >= 0.50 || (priceOut !== null && priceOut >= 1.5)) return 'balanced'
  return 'lite'
}

export function aaIndexToNorm(score) {
  if (score === null || score === undefined || !Number.isFinite(Number(score))) return null
  const v = Number(score)
  if (v <= 0) return 0
  if (v <= 1.0) return clamp(v, 0, 1)
  if (v <= 10.0) return clamp(v / 10.0, 0, 1)
  return clamp(v / 100.0, 0, 1)
}

function catalogCompositeIntel(local) {
  const c = local?.caps || {}
  const vals = [c.reasoning, c.coding, c.agentic, c.writing, c.chinese].map(Number).filter(Number.isFinite)
  if (!vals.length) return 0.65
  const avg10 = vals.reduce((a, b) => a + b, 0) / vals.length
  return clamp(avg10 / 10.0, 0.1, 1.0)
}

function buildLocalIndex(localModels) {
  const byId = new Map()
  const byCanonical = new Map()
  for (const m of localModels) {
    byId.set(String(m.id).toLowerCase(), m)
    if (m.apiModel) byId.set(String(m.apiModel).toLowerCase(), m)
    const ck = canonicalKey(m.id)
    if (ck && !byCanonical.has(ck)) byCanonical.set(ck, m)
    const nk = canonicalKey(m.name)
    if (nk && !byCanonical.has(nk)) byCanonical.set(nk, m)
  }
  return { byId, byCanonical }
}

function matchLocalModel(aaModel, idx) {
  const candidates = [aaModel.slug, aaModel.id, aaModel.name].filter(Boolean)
  for (const c of candidates) {
    const exact = idx.byId.get(String(c).toLowerCase())
    if (exact) return exact
  }
  for (const c of candidates) {
    const ck = canonicalKey(c)
    if (ck && idx.byCanonical.has(ck)) return idx.byCanonical.get(ck)
  }
  return null
}

function estimateEffectiveTaskCost(priceIn, priceOut, effort, costToRun) {
  if (costToRun !== null && Number.isFinite(costToRun) && costToRun > 0) {
    return Math.max(0.01, costToRun / 150)
  }
  const pIn = Number.isFinite(priceIn) && priceIn >= 0 ? priceIn : 1.0
  const pOut = Number.isFinite(priceOut) && priceOut >= 0 ? priceOut : Math.max(pIn * 3, 2.0)
  const mult = EFFORT_COST_MULT[effort] ?? 1.35
  return Math.max(0.01, (3 * pIn + 1 * pOut * mult) / 4)
}

function estimateTimePerTask(speedTps, ttftSeconds, effort, aaTimePerTaskSeconds) {
  if (aaTimePerTaskSeconds !== null && Number.isFinite(aaTimePerTaskSeconds) && aaTimePerTaskSeconds > 0) {
    return aaTimePerTaskSeconds
  }
  const tps = Number.isFinite(speedTps) && speedTps > 1 ? speedTps : 60
  const ttft = Number.isFinite(ttftSeconds) && ttftSeconds >= 0 ? ttftSeconds : 0.6
  const outTokens = 900 * (EFFORT_TIME_MULT[effort] ?? 1.45)
  return Math.max(0.5, ttft + outTokens / tps)
}

function computeSafetyReliability({ intelNorm, reasoningNorm, tier, effort, aaRaw, hasLiveAA }) {
  const tierBase = tier === 'flagship' ? 0.88 : tier === 'balanced' ? 0.74 : 0.56
  const effBonus = effort === 'max' || effort === 'xhigh' ? 0.04 : effort === 'high' ? 0.02 : effort === 'low' ? -0.04 : 0

  let hallucinationRisk = clamp(1 - (0.55 * intelNorm + 0.45 * tierBase), 0.04, 0.85)
  if (aaRaw?.safety?.hallucinationRate !== null && aaRaw?.safety?.hallucinationRate !== undefined) {
    const rawH = Number(aaRaw.safety.hallucinationRate)
    hallucinationRisk = clamp(rawH > 1 ? rawH / 100 : rawH, 0.01, 0.99)
  }

  let reliabilityNorm = clamp(1 - hallucinationRisk, 0.05, 0.98)
  if (aaRaw?.safety?.reliabilityScore !== null && aaRaw?.safety?.reliabilityScore !== undefined) {
    reliabilityNorm = clamp(aaIndexToNorm(aaRaw.safety.reliabilityScore) ?? reliabilityNorm, 0.05, 0.99)
  } else if (aaRaw?.safety?.omniscienceIndex !== null && aaRaw?.safety?.omniscienceIndex !== undefined) {
    // AA Omniscience ranges roughly -100..+100; map smoothly onto 0.1..0.98
    const omni = Number(aaRaw.safety.omniscienceIndex)
    const mapped = clamp((omni + 100) / 200, 0.08, 0.98)
    reliabilityNorm = clamp(0.5 * reliabilityNorm + 0.5 * mapped, 0.05, 0.99)
  }

  const consistencyNorm = clamp(0.5 * reasoningNorm + 0.35 * tierBase + 0.15 * reliabilityNorm + effBonus, 0.1, 0.99)
  const trustedAccess = Boolean(aaRaw?.safety?.trustedAccess)
  // Restricted/less-safeguarded cyber models get a small safety penalty unless explicitly requested
  const safetyHeadroomNorm = clamp(
    0.45 * reliabilityNorm + 0.35 * consistencyNorm + 0.20 * intelNorm - (trustedAccess ? 0.12 : 0),
    0.05,
    0.99
  )

  let freshnessNorm = hasLiveAA ? 0.92 : 0.62
  if (aaRaw?.releaseDate) {
    const relMs = Date.parse(aaRaw.releaseDate)
    if (Number.isFinite(relMs)) {
      const ageDays = Math.max(0, (Date.now() - relMs) / (86400 * 1000))
      const recency = clamp(1 - ageDays / 730, 0.35, 1.0)
      freshnessNorm = clamp(0.6 * freshnessNorm + 0.4 * recency, 0.3, 1.0)
    }
  }

  return {
    reliabilityNorm: Number(reliabilityNorm.toFixed(4)),
    hallucinationRisk: Number(hallucinationRisk.toFixed(4)),
    consistencyNorm: Number(consistencyNorm.toFixed(4)),
    safetyHeadroomNorm: Number(safetyHeadroomNorm.toFixed(4)),
    freshnessNorm: Number(freshnessNorm.toFixed(4)),
    trustedAccess,
  }
}

function buildCandidateFromMerged({
  baseId,
  candidateId,
  name,
  provider,
  region,
  tier,
  effort,
  isReasoningModel,
  intelNorm,
  codingNorm,
  agenticNorm,
  reasoningNorm,
  writingNorm,
  chineseNorm,
  priceIn,
  priceInCached,
  priceOut,
  costToRun,
  speedTps,
  ttftSeconds,
  timePerTaskSeconds,
  contextK,
  modalities,
  openWeights,
  hasLiveAA,
  aaRaw,
  localModel,
}) {
  const effCost = estimateEffectiveTaskCost(priceIn, priceOut, effort, costToRun)
  const effTime = estimateTimePerTask(speedTps, ttftSeconds, effort, timePerTaskSeconds)
  const family = inferFamilyKey(name, baseId)
  const effPriceIn = Number.isFinite(priceIn) ? priceIn : 1.0
  const effPriceOut = Number.isFinite(priceOut) ? priceOut : 4.0
  const effPriceCached = Number.isFinite(priceInCached) ? priceInCached : Number((effPriceIn * 0.25).toFixed(4))

  const safety = computeSafetyReliability({
    intelNorm: clamp(intelNorm, 0, 1),
    reasoningNorm: clamp(reasoningNorm, 0, 1),
    tier,
    effort,
    aaRaw,
    hasLiveAA,
  })

  const candidate = {
    candidateId,
    baseModelId: baseId,
    apiModel: localModel?.apiModel ?? baseId,
    name,
    family,
    provider,
    region,
    tier,
    effort,
    isReasoningModel: Boolean(isReasoningModel),
    source: hasLiveAA ? (localModel ? 'aa+local' : 'aa-live') : 'local-catalog',
    hasLiveAA: Boolean(hasLiveAA),
    metrics: {
      intelligenceNorm: clamp(intelNorm, 0, 1),
      codingNorm: clamp(codingNorm, 0, 1),
      agenticNorm: clamp(agenticNorm, 0, 1),
      reasoningNorm: clamp(reasoningNorm, 0, 1),
      writingNorm: clamp(writingNorm, 0, 1),
      chineseNorm: clamp(chineseNorm, 0, 1),
      aaIntelligenceIndex: aaRaw?.evaluations?.intelligenceIndex ?? null,
      aaCodingIndex: aaRaw?.evaluations?.codingIndex ?? null,
      aaAgenticIndex: aaRaw?.evaluations?.agenticIndex ?? null,
      priceIn: effPriceIn,
      priceInCached: effPriceCached,
      priceOut: effPriceOut,
      effectiveTaskCost: Number(effCost.toFixed(4)),
      costToRun: costToRun ?? null,
      speedTps: Number.isFinite(speedTps) ? speedTps : 60,
      ttftSeconds: Number.isFinite(ttftSeconds) ? ttftSeconds : 0.6,
      timePerTaskSeconds: Number(effTime.toFixed(2)),
      contextK: Number.isFinite(contextK) ? contextK : 128,
      reliabilityNorm: safety.reliabilityNorm,
      hallucinationRisk: safety.hallucinationRisk,
      consistencyNorm: safety.consistencyNorm,
      safetyHeadroomNorm: safety.safetyHeadroomNorm,
      freshnessNorm: safety.freshnessNorm,
      trustedAccess: safety.trustedAccess,
    },
    dimensions: {
      specs: {
        contextK: Number.isFinite(contextK) ? contextK : 128,
        modalities: {
          image: Boolean(modalities?.image),
          video: Boolean(modalities?.video),
          audio: Boolean(modalities?.audio),
        },
        openWeights: Boolean(openWeights),
        region,
        provider,
        parameters: aaRaw?.parameters ?? null,
        licensing: aaRaw?.licensing ?? (openWeights ? 'open-weights' : 'proprietary'),
        releaseDate: aaRaw?.releaseDate ?? null,
      },
      intelligence: {
        intelligenceNorm: Number(clamp(intelNorm, 0, 1).toFixed(4)),
        codingNorm: Number(clamp(codingNorm, 0, 1).toFixed(4)),
        agenticNorm: Number(clamp(agenticNorm, 0, 1).toFixed(4)),
        reasoningNorm: Number(clamp(reasoningNorm, 0, 1).toFixed(4)),
        writingNorm: Number(clamp(writingNorm, 0, 1).toFixed(4)),
        chineseNorm: Number(clamp(chineseNorm, 0, 1).toFixed(4)),
        aaIntelligenceIndex: aaRaw?.evaluations?.intelligenceIndex ?? null,
        aaCodingIndex: aaRaw?.evaluations?.codingIndex ?? null,
        aaAgenticIndex: aaRaw?.evaluations?.agenticIndex ?? null,
      },
      performance: {
        speedTps: Number.isFinite(speedTps) ? speedTps : 60,
        ttftSeconds: Number.isFinite(ttftSeconds) ? ttftSeconds : 0.6,
        timePerTaskSeconds: Number(effTime.toFixed(2)),
        effort,
        isReasoningModel: Boolean(isReasoningModel),
      },
      economics: {
        priceIn: effPriceIn,
        priceInCached: effPriceCached,
        priceOut: effPriceOut,
        effectiveTaskCost: Number(effCost.toFixed(4)),
        costToRun: costToRun ?? null,
      },
      safetyReliability: {
        reliabilityNorm: safety.reliabilityNorm,
        hallucinationRisk: safety.hallucinationRisk,
        consistencyNorm: safety.consistencyNorm,
        safetyHeadroomNorm: safety.safetyHeadroomNorm,
        freshnessNorm: safety.freshnessNorm,
        trustedAccess: safety.trustedAccess,
        hasLiveAA: Boolean(hasLiveAA),
        tier,
      },
    },
    modalities: {
      image: Boolean(modalities?.image),
      video: Boolean(modalities?.video),
      audio: Boolean(modalities?.audio),
    },
    openWeights: Boolean(openWeights),
    releaseDate: aaRaw?.releaseDate ?? null,
    note: localModel?.note ?? (aaRaw ? `AA live (${aaRaw.creator})` : ''),
  }

  candidate.featureSchema = MODEL_FEATURE_SCHEMA
  candidate.features = candidateFeatureVector(candidate)
  return candidate
}

/**
 * Compute the canonical 26-dimensional `aa-5dim-v1` numeric feature vector grouped into the 5 core pillars.
 */
export function candidateFeatureVector(cand) {
  const m = cand.metrics || {}
  const mod = cand.modalities || {}
  const effortScalar = EFFORT_SCALAR[cand.effort] ?? 0.45
  const tierScalar = TIER_SCALAR[cand.tier] ?? 0.65

  // 1. 基础规格 (5)
  const logContextK = clamp(Math.log10(Math.max(4, m.contextK ?? 128) + 1) / 3.5, 0, 1.5)
  const hasVision = mod.image ? 1.0 : 0.0
  const hasVideo = mod.video ? 1.0 : 0.0
  const isOpenWeights = cand.openWeights ? 1.0 : 0.0
  const isCnRegion = cand.region === 'cn' ? 1.0 : 0.0

  // 2. 智能能力 (6)
  const intelligenceNorm = clamp(m.intelligenceNorm ?? 0.5, 0, 1)
  const codingNorm = clamp(m.codingNorm ?? intelligenceNorm, 0, 1)
  const agenticNorm = clamp(m.agenticNorm ?? intelligenceNorm, 0, 1)
  const reasoningNorm = clamp(m.reasoningNorm ?? intelligenceNorm, 0, 1)
  const writingNorm = clamp(m.writingNorm ?? intelligenceNorm, 0, 1)
  const chineseNorm = clamp(m.chineseNorm ?? (isCnRegion ? Math.max(0.8, intelligenceNorm) : intelligenceNorm * 0.85), 0, 1)

  // 3. 推理性能 (5)
  const logSpeedTps = clamp(Math.log10(Math.max(1, m.speedTps ?? 60) + 1) / 3.0, 0, 1.5)
  const logTtftSec = clamp(Math.log10(Math.max(0.05, m.ttftSeconds ?? 0.6) + 0.1) / 2.0 + 0.5, 0, 1.5)
  const logTimePerTask = clamp(Math.log10(Math.max(0.5, m.timePerTaskSeconds ?? 15) + 1) / 3.5, 0, 1.5)
  const isReasoningModel = cand.isReasoningModel ? 1.0 : 0.0

  // 4. 成本经济性 (5)
  const logPriceIn = clamp((Math.log10(Math.max(0, m.priceIn ?? 1) + 0.05) + 1.3) / 3.5, 0, 1.5)
  const logPriceOut = clamp((Math.log10(Math.max(0, m.priceOut ?? 4) + 0.05) + 1.3) / 3.8, 0, 1.5)
  const logPriceCached = clamp((Math.log10(Math.max(0, m.priceInCached ?? (m.priceIn ?? 1) * 0.25) + 0.02) + 1.7) / 3.8, 0, 1.5)
  const logEffTaskCost = clamp((Math.log10(Math.max(0, m.effectiveTaskCost ?? 2) + 0.05) + 1.3) / 3.8, 0, 1.5)
  const valueRatioPrior = clamp(intelligenceNorm / (0.35 + logEffTaskCost), 0, 2.0) / 2.0

  // 5. 安全与可靠性 (5)
  const reliabilityNorm = clamp(m.reliabilityNorm ?? 0.72, 0, 1)
  const consistencyNorm = clamp(m.consistencyNorm ?? 0.72, 0, 1)
  const safetyHeadroomNorm = clamp(m.safetyHeadroomNorm ?? 0.72, 0, 1)
  const freshnessNorm = clamp(m.freshnessNorm ?? (cand.hasLiveAA ? 0.92 : 0.62), 0, 1)

  return [
    // specs [0..4]
    logContextK, hasVision, hasVideo, isOpenWeights, isCnRegion,
    // intelligence [5..10]
    intelligenceNorm, codingNorm, agenticNorm, reasoningNorm, writingNorm, chineseNorm,
    // performance [11..15]
    logSpeedTps, logTtftSec, logTimePerTask, effortScalar, isReasoningModel,
    // economics [16..20]
    logPriceIn, logPriceOut, logPriceCached, logEffTaskCost, valueRatioPrior,
    // safetyReliability [21..25]
    reliabilityNorm, consistencyNorm, safetyHeadroomNorm, freshnessNorm, tierScalar,
  ].map(x => Number(x.toFixed(6)))
}

/**
 * Merge live Artificial Analysis snapshot records with local `models/catalog.json`.
 */
export function mergeLiveAndLocalCatalog({
  aaModels = [],
  localModels = null,
  expandLocalEfforts = true,
} = {}) {
  const local = Array.isArray(localModels) ? localModels : loadLocalCatalogAll().models
  const idx = buildLocalIndex(local)
  const candidates = []
  const matchedLocalIds = new Set()

  // 1. Ingest all live AA models first (preserving explicit AA effort variants)
  for (const aa of aaModels) {
    const matched = matchLocalModel(aa, idx)
    if (matched) matchedLocalIds.add(matched.id)

    const provider = matched?.provider ?? inferProvider(aa.creator, aa.name, aa.slug)
    const region = inferRegion(provider, matched?.region)
    const effort = aa.effortVariant ?? matched?.effortDefault ?? 'medium'
    const isReasoning = Boolean(
      aa.effortVariant ||
      (matched && matched.thinking && matched.thinking !== 'none') ||
      /reason|think|o[134]|r1|astra|sol|fable/i.test(aa.name)
    )

    const localIntel = matched ? catalogCompositeIntel(matched) : null
    const aaIntel = aaIndexToNorm(aa.evaluations?.intelligenceIndex)
    const intelNorm = aaIntel ?? localIntel ?? 0.55

    const codingNorm = aaIndexToNorm(aa.evaluations?.codingIndex)
      ?? (matched?.caps?.coding ? matched.caps.coding / 10 : intelNorm)
    const agenticNorm = aaIndexToNorm(aa.evaluations?.agenticIndex)
      ?? (matched?.caps?.agentic ? matched.caps.agentic / 10 : intelNorm)
    const reasoningNorm = aaIndexToNorm(aa.evaluations?.mathIndex)
      ?? (matched?.caps?.reasoning ? matched.caps.reasoning / 10 : intelNorm)
    const writingNorm = matched?.caps?.writing ? matched.caps.writing / 10 : clamp(intelNorm * 0.96, 0.1, 1)
    const chineseNorm = matched?.caps?.chinese
      ? matched.caps.chinese / 10
      : (region === 'cn' ? clamp(Math.max(intelNorm + 0.08, 0.78), 0, 1) : clamp(intelNorm * 0.88, 0.1, 1))

    const priceIn = aa.pricing?.priceIn ?? matched?.priceIn ?? 1.0
    const priceInCached = aa.pricing?.priceInCached ?? matched?.priceInCached ?? null
    const priceOut = aa.pricing?.priceOut ?? matched?.priceOut ?? Math.max(priceIn * 3, 2.0)
    const speedTps = aa.performance?.speedTps ?? matched?.speedTps ?? 65
    const ttftSeconds = aa.performance?.ttftSeconds ?? (matched?.physics?.baseTtftMs ? matched.physics.baseTtftMs / 1000 : 0.6)
    const timePerTaskSeconds = aa.performance?.timePerTaskSeconds ?? null
    const contextK = aa.contextK ?? matched?.contextK ?? 128
    const modalities = {
      image: Boolean(aa.modalities?.image ?? matched?.modalities?.image ?? false),
      video: Boolean(aa.modalities?.video ?? matched?.modalities?.video ?? false),
      audio: Boolean(aa.modalities?.audio ?? matched?.modalities?.audio ?? false),
    }
    const openWeights = aa.openWeights ?? matched?.openWeights ?? false
    const tier = matched?.tier ?? inferTier(intelNorm, priceOut, aa.name)

    const baseId = matched?.id ?? aa.slug
    const candidateId = `${aa.slug}@${effort}`

    candidates.push(buildCandidateFromMerged({
      baseId,
      candidateId,
      name: aa.effortVariant ? aa.name : `${aa.name} (${effort})`,
      provider,
      region,
      tier,
      effort,
      isReasoningModel: isReasoning,
      intelNorm,
      codingNorm,
      agenticNorm,
      reasoningNorm,
      writingNorm,
      chineseNorm,
      priceIn,
      priceInCached,
      priceOut,
      costToRun: aa.pricing?.costToRun ?? null,
      speedTps,
      ttftSeconds,
      timePerTaskSeconds,
      contextK,
      modalities,
      openWeights,
      hasLiveAA: true,
      aaRaw: aa,
      localModel: matched,
    }))
  }

  // 2. Include unmatched local catalog models (or all local models when AA is offline)
  for (const lm of local) {
    if (matchedLocalIds.has(lm.id)) continue
    const supportsEffort = lm.thinking === 'effort' || lm.thinking === 'adaptive' || lm.thinking === 'budget'
    const efforts = (expandLocalEfforts && supportsEffort)
      ? (lm.tier === 'flagship' ? ['medium', 'high', 'max'] : ['low', 'medium', 'high'])
      : [lm.effortDefault || 'medium']

    const baseIntel = catalogCompositeIntel(lm)
    const baseCoding = (lm.caps?.coding ?? 7) / 10
    const baseAgentic = (lm.caps?.agentic ?? 7) / 10
    const baseReason = (lm.caps?.reasoning ?? 7) / 10
    const baseWrite = (lm.caps?.writing ?? 7) / 10
    const baseZh = (lm.caps?.chinese ?? 7) / 10

    for (const eff of efforts) {
      const qDelta = supportsEffort ? (EFFORT_QUAL_DELTA[eff] ?? 0) : 0
      const baseDefaultDelta = supportsEffort ? (EFFORT_QUAL_DELTA[lm.effortDefault || 'high'] ?? 0) : 0
      const relDelta = qDelta - baseDefaultDelta

      candidates.push(buildCandidateFromMerged({
        baseId: lm.id,
        candidateId: `${lm.id}@${eff}`,
        name: supportsEffort ? `${lm.name} (${eff})` : lm.name,
        provider: lm.provider,
        region: inferRegion(lm.provider, lm.region),
        tier: lm.tier || inferTier(baseIntel, lm.priceOut, lm.name),
        effort: eff,
        isReasoningModel: lm.thinking !== 'none',
        intelNorm: clamp(baseIntel + relDelta, 0.1, 1.0),
        codingNorm: clamp(baseCoding + relDelta * 1.1, 0.1, 1.0),
        agenticNorm: clamp(baseAgentic + relDelta * 1.15, 0.1, 1.0),
        reasoningNorm: clamp(baseReason + relDelta * 1.25, 0.1, 1.0),
        writingNorm: clamp(baseWrite + relDelta * 0.6, 0.1, 1.0),
        chineseNorm: clamp(baseZh + relDelta * 0.5, 0.1, 1.0),
        priceIn: lm.priceIn ?? 1.0,
        priceInCached: lm.priceInCached ?? null,
        priceOut: lm.priceOut ?? 4.0,
        costToRun: null,
        speedTps: lm.speedTps ?? 65,
        ttftSeconds: lm.physics?.baseTtftMs ? lm.physics.baseTtftMs / 1000 : 0.6,
        timePerTaskSeconds: null,
        contextK: lm.contextK ?? 128,
        modalities: lm.modalities ?? {},
        openWeights: Boolean(lm.openWeights),
        hasLiveAA: false,
        aaRaw: null,
        localModel: lm,
      }))
    }
  }

  return {
    schema: MODEL_FEATURE_SCHEMA,
    featureDim: MODEL_FEATURE_DIM,
    coreDimensions: CORE_DIMENSIONS,
    totalCandidates: candidates.length,
    liveAACount: candidates.filter(c => c.hasLiveAA).length,
    localOnlyCount: candidates.filter(c => !c.hasLiveAA).length,
    matchedLocalCount: matchedLocalIds.size,
    candidates,
  }
}
