// Independent, versioned model capability and pricing metadata resolver for repair utility routing.
// Strictly isolated from legacy lib/session-lock.mjs fallback behavior so off/shadow modes never drift.
// Uses token-boundary matching (fixing the `gemini` contains `mini` substring bug) and public API specs.

import { normalizeModelKey } from './session-lock.mjs'

export const MODEL_META_VERSION = 'repair-meta-v1'

// Standard code task need weights matching router.mjs TASK_NEED_WEIGHTS.code
const CODE_WEIGHTS = { reasoning: 0.25, coding: 0.45, chinese: 0.05, writing: 0.0, agentic: 0.25 }
const DEFAULT_IN_WEIGHT = 0.60
const DEFAULT_OUT_WEIGHT = 0.40

// Public official model list prices (USD / 1M tokens) and pre-existing family capability tiers
// for widely-used models not present in models/catalog.json. Strictly public vendor specs — never
// fitted to or derived from any blind evaluation outcomes.
const PUBLIC_REFERENCE_SPECS = new Map([
  // Anthropic Claude 4.5 & 4.6 series
  ['claude-haiku-4-5',    { canonicalId: 'claude-haiku-4-5',  provider: 'anthropic', tier: 'lite',     cap: 7.6, priceIn: 1.00, priceOut: 5.00 }],
  ['claude-4-5-haiku',    { canonicalId: 'claude-haiku-4-5',  provider: 'anthropic', tier: 'lite',     cap: 7.6, priceIn: 1.00, priceOut: 5.00 }],
  ['claude-sonnet-4-5',   { canonicalId: 'claude-sonnet-4-5', provider: 'anthropic', tier: 'pro',      cap: 8.5, priceIn: 3.00, priceOut: 15.00 }],
  ['claude-4-5-sonnet',   { canonicalId: 'claude-sonnet-4-5', provider: 'anthropic', tier: 'pro',      cap: 8.5, priceIn: 3.00, priceOut: 15.00 }],
  ['claude-opus-4-5',     { canonicalId: 'claude-opus-4-5',   provider: 'anthropic', tier: 'flagship', cap: 9.1, priceIn: 5.00, priceOut: 25.00 }],
  ['claude-4-5-opus',     { canonicalId: 'claude-opus-4-5',   provider: 'anthropic', tier: 'flagship', cap: 9.1, priceIn: 5.00, priceOut: 25.00 }],
  ['claude-opus-4-6',     { canonicalId: 'claude-opus-4-6',   provider: 'anthropic', tier: 'flagship', cap: 9.4, priceIn: 5.00, priceOut: 25.00 }],
  ['claude-4-6-opus',     { canonicalId: 'claude-opus-4-6',   provider: 'anthropic', tier: 'flagship', cap: 9.4, priceIn: 5.00, priceOut: 25.00 }],

  // OpenAI GPT-5 series (public official pricing: nano $0.05/$0.40, mini $0.25/$2, gpt-5 $1.25/$10, gpt-5.2 $1.75/$14)
  ['gpt-5-nano',          { canonicalId: 'gpt-5-nano',        provider: 'openai',    tier: 'lite',     cap: 7.2, priceIn: 0.05, priceOut: 0.40 }],
  ['gpt-5-mini',          { canonicalId: 'gpt-5-mini',        provider: 'openai',    tier: 'lite',     cap: 8.1, priceIn: 0.25, priceOut: 2.00 }],
  ['gpt-5',               { canonicalId: 'gpt-5',             provider: 'openai',    tier: 'flagship', cap: 9.1, priceIn: 1.25, priceOut: 10.00 }],
  ['gpt-5-2',             { canonicalId: 'gpt-5-2',           provider: 'openai',    tier: 'flagship', cap: 9.3, priceIn: 1.75, priceOut: 14.00 }],
  ['gpt-5-2-high',        { canonicalId: 'gpt-5-2',           provider: 'openai',    tier: 'flagship', cap: 9.3, priceIn: 1.75, priceOut: 14.00 }],
  ['gpt-5-2-codex',       { canonicalId: 'gpt-5-2-codex',     provider: 'openai',    tier: 'flagship', cap: 9.4, priceIn: 1.75, priceOut: 14.00 }],

  // Google Gemini 3 series (public official pricing: 3-flash $0.50/$3, 3-pro $2/$12)
  ['gemini-3-flash',      { canonicalId: 'gemini-3-flash',    provider: 'gemini',    tier: 'pro',      cap: 8.5, priceIn: 0.50, priceOut: 3.00 }],
  ['gemini-3-flash-high', { canonicalId: 'gemini-3-flash',    provider: 'gemini',    tier: 'pro',      cap: 8.5, priceIn: 0.50, priceOut: 3.00 }],
  ['gemini-3-pro',        { canonicalId: 'gemini-3-pro',      provider: 'gemini',    tier: 'flagship', cap: 9.2, priceIn: 2.00, priceOut: 12.00 }],
  ['gemini-3-pro-high',   { canonicalId: 'gemini-3-pro',      provider: 'gemini',    tier: 'flagship', cap: 9.2, priceIn: 2.00, priceOut: 12.00 }],

  // DeepSeek / GLM / Kimi / MiniMax historical public specs
  ['deepseek-3-2',        { canonicalId: 'deepseek-3-2',      provider: 'deepseek',  tier: 'pro',      cap: 8.7, priceIn: 0.28, priceOut: 0.42 }],
  ['deepseek-3-2-high',   { canonicalId: 'deepseek-3-2',      provider: 'deepseek',  tier: 'pro',      cap: 8.7, priceIn: 0.28, priceOut: 0.42 }],
  ['deepseek-v3-2',       { canonicalId: 'deepseek-3-2',      provider: 'deepseek',  tier: 'pro',      cap: 8.7, priceIn: 0.28, priceOut: 0.42 }],
  ['glm-5',               { canonicalId: 'glm-5',             provider: 'glm',       tier: 'pro',      cap: 8.7, priceIn: 1.00, priceOut: 3.20 }],
  ['glm-5-high',          { canonicalId: 'glm-5',             provider: 'glm',       tier: 'pro',      cap: 8.7, priceIn: 1.00, priceOut: 3.20 }],
  ['kimi-k2-5',           { canonicalId: 'kimi-k2-5',         provider: 'kimi',      tier: 'pro',      cap: 8.8, priceIn: 0.60, priceOut: 2.50 }],
  ['kimi-k2-5-high',      { canonicalId: 'kimi-k2-5',         provider: 'kimi',      tier: 'pro',      cap: 8.8, priceIn: 0.60, priceOut: 2.50 }],
  ['minimax-2-5',         { canonicalId: 'minimax-2-5',       provider: 'minimax',   tier: 'pro',      cap: 8.5, priceIn: 0.30, priceOut: 1.20 }],
  ['minimax-2-5-high',    { canonicalId: 'minimax-2-5',       provider: 'minimax',   tier: 'pro',      cap: 8.5, priceIn: 0.30, priceOut: 1.20 }],
])

const ULTRA_LITE_TOKENS = new Set(['nano', 'tiny', 'micro'])
const LITE_TOKENS = new Set(['mini', 'flash', 'haiku', 'lite', 'small', 'fast', 'air', 'turbo'])
const FLAGSHIP_TOKENS = new Set(['opus', 'max', 'ultra', 'flagship', 'fable', 'astra', 'argon', 'codex', 'reasoner', 'r1'])

function blendedUnitPrice(priceIn, priceOut) {
  if (!Number.isFinite(priceIn) || !Number.isFinite(priceOut) || priceIn < 0 || priceOut < 0) return null
  const q = DEFAULT_IN_WEIGHT * priceIn + DEFAULT_OUT_WEIGHT * priceOut
  return q > 0 ? q : null
}

function thetaFromCap(cap) {
  const clamped = Math.max(0, Math.min(10, cap))
  return (clamped / 10) ** 3
}

function codeCapFromCaps(caps) {
  if (!caps || typeof caps !== 'object') return null
  let q = 0
  let weightSum = 0
  for (const [dim, w] of Object.entries(CODE_WEIGHTS)) {
    if (w <= 0) continue
    const v = caps[dim]
    if (!Number.isFinite(v)) return null
    q += w * v
    weightSum += w
  }
  return weightSum > 0 ? q / weightSum : null
}

/**
 * Token-boundary tier & prior resolution for unlisted custom models.
 * Splits on non-alphanumeric delimiters so `gemini` NEVER matches `mini`.
 */
function inferTokenBoundedSpec(model) {
  const norm = normalizeModelKey(model.apiModel ?? model.id ?? '')
  if (!norm) return null
  const stripped = norm.replace(/-(?:low|medium|high|xhigh|max)$/i, '')
  const ref = PUBLIC_REFERENCE_SPECS.get(norm) ?? PUBLIC_REFERENCE_SPECS.get(stripped)
  if (ref) {
    const unitPrice = blendedUnitPrice(ref.priceIn, ref.priceOut)
    return {
      canonicalId: ref.canonicalId,
      tier: ref.tier,
      theta: thetaFromCap(ref.cap),
      baseUnitPrice: unitPrice,
      liveUnitPrice: unitPrice,
      repricingFactor: 1,
      metaSource: 'public_reference_spec',
      identifiable: true,
    }
  }

  const tokens = norm.split('-').filter(Boolean)
  const tokenSet = new Set(tokens)
  const isUltraLite = tokens.some(t => ULTRA_LITE_TOKENS.has(t))
  const isLite = !isUltraLite && tokens.some(t => LITE_TOKENS.has(t))
  const isGeminiPro = tokenSet.has('gemini') && tokenSet.has('pro') && !isLite
  const isFlagship = !isUltraLite && !isLite && (tokens.some(t => FLAGSHIP_TOKENS.has(t)) || isGeminiPro)
  const codingBoost = (tokenSet.has('codex') || tokenSet.has('code') || tokenSet.has('coder')) ? 0.25 : 0

  let tier, cap, priceIn, priceOut
  if (isUltraLite) {
    tier = 'lite'; cap = 7.1 + codingBoost; priceIn = 0.08; priceOut = 0.40
  } else if (isLite) {
    tier = 'lite'; cap = 7.7 + codingBoost; priceIn = 0.40; priceOut = 1.80
  } else if (isFlagship) {
    tier = 'flagship'; cap = 9.2 + codingBoost; priceIn = 4.00; priceOut = 18.00
  } else {
    tier = 'pro'; cap = 8.6 + codingBoost; priceIn = 1.50; priceOut = 6.00
  }

  const unitPrice = blendedUnitPrice(priceIn, priceOut)
  return {
    canonicalId: stripped || norm,
    tier,
    theta: thetaFromCap(Math.min(9.9, cap)),
    baseUnitPrice: unitPrice,
    liveUnitPrice: unitPrice,
    repricingFactor: 1,
    metaSource: 'token_bounded_heuristic',
    identifiable: true,
  }
}

/**
 * Resolve repair-utility metadata for a single model entry from router's candidate list.
 * Supports optional trusted price overrides (`livePriceIn`/`livePriceOut`) separated from
 * the cross-model base price `baseUnitPrice` so same-model repricing scales linearly (k^1).
 */
export function resolveRepairModelMeta(model, overrides = null) {
  if (!model || typeof model !== 'object' || typeof model.id !== 'string') {
    return { id: null, identifiable: false, reason: 'invalid_model' }
  }

  const isCatalogTrusted = model.catalogMatch === 'exact' || model.catalogMatch === 'alias' ||
    (model.catalogMatch == null && model.note !== '来自客户端白名单的未收录模型（按模型族系推断基础能力）')

  let resolved
  if (isCatalogTrusted) {
    const cap = codeCapFromCaps(model.caps)
    const unitPrice = blendedUnitPrice(model.priceIn, model.priceOut)
    if (cap === null || unitPrice === null) {
      return { id: model.id, identifiable: false, reason: 'missing_catalog_cap_or_price' }
    }
    resolved = {
      canonicalId: normalizeModelKey(model.apiModel ?? model.id),
      tier: model.tier,
      theta: thetaFromCap(cap),
      baseUnitPrice: unitPrice,
      liveUnitPrice: unitPrice,
      repricingFactor: 1,
      metaSource: model.catalogMatch === 'alias' ? 'catalog_alias' : 'catalog_exact',
      identifiable: true,
    }
  } else {
    resolved = inferTokenBoundedSpec(model)
    if (!resolved) {
      return { id: model.id, identifiable: false, reason: 'unresolvable_model_id' }
    }
  }

  // Optional explicit same-model repricing override (trusted host/runtime config only)
  const ov = overrides?.[model.id] ?? overrides?.[resolved.canonicalId]
  if (ov && Number.isFinite(ov.repricingFactor) && ov.repricingFactor > 0) {
    resolved.repricingFactor = ov.repricingFactor
    resolved.liveUnitPrice = resolved.baseUnitPrice * ov.repricingFactor
  } else if (ov && Number.isFinite(ov.priceIn) && Number.isFinite(ov.priceOut)) {
    const live = blendedUnitPrice(ov.priceIn, ov.priceOut)
    if (live !== null && resolved.baseUnitPrice > 0) {
      resolved.liveUnitPrice = live
      resolved.repricingFactor = live / resolved.baseUnitPrice
    }
  }

  return {
    id: model.id,
    apiModel: model.apiModel ?? model.id,
    apiProtocol: model.apiProtocol ?? null,
    provider: model.provider ?? null,
    ...resolved,
  }
}

/**
 * Resolve metadata for an entire feasible candidate pool and detect identity/tie conflicts
 * (two distinct candidates collapsing to identical capability & price without paired residuals).
 */
export function resolveCandidatePoolMeta(models, { pairedIds = null, repricingOverrides = null } = {}) {
  const byId = new Map()
  const list = []
  for (const m of models) {
    const meta = resolveRepairModelMeta(m, repricingOverrides)
    if (!meta.identifiable) {
      return { ok: false, reason: meta.reason ?? 'unidentifiable_candidate', conflicts: [m?.id], byId, list }
    }
    byId.set(meta.id, meta)
    list.push(meta)
  }

  const conflicts = []
  const pairedSet = pairedIds ? new Set(pairedIds) : null
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j]
      const bothPaired = pairedSet && pairedSet.has(a.canonicalId) && pairedSet.has(b.canonicalId) && a.canonicalId !== b.canonicalId
      if (bothPaired) continue
      const sameTheta = Math.abs(a.theta - b.theta) < 1e-6
      const samePrice = Math.abs(a.baseUnitPrice - b.baseUnitPrice) < 1e-6 && Math.abs(a.repricingFactor - b.repricingFactor) < 1e-6
      if (sameTheta && samePrice) {
        conflicts.push([a.id, b.id])
      }
    }
  }

  if (conflicts.length > 0) {
    return { ok: false, reason: 'identity_conflict', conflicts, byId, list }
  }
  return { ok: true, reason: null, conflicts: [], byId, list }
}
