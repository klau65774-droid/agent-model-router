// Zero-dependency platform model pool scoping, single-model effort-variant expansion,
// and host-platform dispatch mapping for Codex, Antigravity, Claude Code, and OpenAI/Anthropic proxies.

import {
  candidateFeatureVector,
  clamp,
  loadLocalCatalogAll,
  mergeLiveAndLocalCatalog,
} from './aa-merger.mjs'
import { inferProfileFromClientInfo } from './clients.mjs'
import { filterModelsByWhitelist, modelIdentifier, normalizeModelKey } from './session-lock.mjs'

const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'max'])
const EFFORT_QUAL_DELTA = Object.freeze({ low: -0.055, medium: -0.015, high: 0.015, xhigh: 0.032, max: 0.045 })
const EFFORT_COST_MULT = Object.freeze({ low: 1.0, medium: 1.35, high: 1.85, xhigh: 2.45, max: 3.10 })
const EFFORT_TIME_MULT = Object.freeze({ low: 1.0, medium: 1.45, high: 2.10, xhigh: 2.90, max: 3.80 })

const NON_CHAT_MODEL_RE = /(?:^|[-_/.])(?:embed|embedding|whisper|tts|dall-e|moderation|transcribe|sora|babbage|davinci|gpt-image|image-gen|realtime|audio-preview|search-preview|text-search|text-similarity|rerank|vision-preview-only|omni-moderation)(?:$|[-_/.])/i

const PROFILE_MATCHERS = Object.freeze({
  openai: c => c.provider === 'openai',
  claude: c => c.provider === 'anthropic' || c.provider === 'claude',
  gemini: c => c.provider === 'gemini' || c.provider === 'google',
  kimi: c => c.provider === 'kimi' || c.provider === 'moonshot',
  deepseek: c => c.provider === 'deepseek',
  qwen: c => c.provider === 'qwen' || c.provider === 'alibaba',
  glm: c => c.provider === 'glm' || c.provider === 'zhipu',
  minimax: c => c.provider === 'minimax',
  doubao: c => c.provider === 'doubao' || c.provider === 'bytedance',
  xai: c => c.provider === 'xai',
  cn: c => c.region === 'cn',
  us: c => c.region === 'us',
  all: () => true,
})

/**
 * Normalize client identifier or MCP `clientInfo.name` into a canonical platform ID.
 */
export function resolvePlatformId(client) {
  if (typeof client !== 'string' || !client.trim()) return null
  const s = client.trim().toLowerCase()
  if (s.includes('antigravity') || s === 'agy') return 'antigravity'
  if (s.includes('codex') || s === 'openai') return 'codex'
  if (s.includes('claude')) return s.includes('desktop') ? 'claude-desktop' : 'claude-code'
  if (s.includes('kimi') || s.includes('moonshot')) return 'kimi-code'
  if (s.includes('gemini')) return 'gemini-cli'
  if (s.includes('qwen')) return 'qwen-code'
  if (s.includes('opencode')) return 'opencode'
  if (s.includes('cursor')) return 'cursor'
  if (s.includes('windsurf')) return 'windsurf'
  if (s.includes('vscode') || s.includes('visual studio code') || s.includes('copilot')) return 'vscode'
  if (s.includes('trae')) return 'trae'
  if (s.includes('cline')) return 'cline'
  if (s.includes('roo')) return 'roo-code'
  if (s.includes('zed')) return 'zed'
  return null
}

/**
 * Resolve effective model profile from explicit profile and/or client identifier.
 */
export function resolvePlatformProfile({ profile = null, client = null } = {}) {
  if (typeof profile === 'string' && profile.trim()) {
    const p = profile.trim().toLowerCase()
    if (Object.hasOwn(PROFILE_MATCHERS, p)) return p
  }
  const inferred = inferProfileFromClientInfo(client)
  if (inferred && Object.hasOwn(PROFILE_MATCHERS, inferred)) return inferred
  return null
}

/**
 * Filter a raw `/v1/models` list down to chat/reasoning/coding model IDs.
 */
export function filterChatModelIds(rawIds) {
  if (!Array.isArray(rawIds)) return []
  const seen = new Set()
  const out = []
  for (const item of rawIds) {
    const id = typeof item === 'string' ? item.trim() : typeof item?.id === 'string' ? item.id.trim() : ''
    if (!id || !modelIdentifier(id) || NON_CHAT_MODEL_RE.test(id)) continue
    if (!seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

/**
 * Synthesize a catalog-like model spec for a platform model ID not yet present in AA or local catalog.
 * Recognizes modern model tiers (e.g., Codex `gpt-6.3-astra`, Antigravity `gemini-4-neon/carbon/hydrogen`).
 */
export function buildFallbackModelSpec(clientModelId, localCatalog = null) {
  const catalog = Array.isArray(localCatalog) ? localCatalog : loadLocalCatalogAll().models
  const base = filterModelsByWhitelist(catalog, [clientModelId]).models[0]
  if (base.catalogMatch !== 'fallback') return base

  const lower = String(clientModelId).toLowerCase()
  const next = { ...base, caps: { ...base.caps }, modalities: { ...base.modalities } }

  if (/(?:^|[^a-z0-9])hydrogen(?:$|[^a-z0-9])/i.test(lower)) {
    next.provider = 'gemini'
    next.apiProtocol = 'gemini-interactions'
    next.tier = 'lite'
    next.caps = { reasoning: 8.2, coding: 8.3, chinese: 8.4, writing: 8.2, agentic: 8.3 }
    next.priceIn = 0.35
    next.priceOut = 1.4
    next.speedTps = 135
    next.contextK = 1000
  } else if (/(?:^|[^a-z0-9])carbon(?:$|[^a-z0-9])/i.test(lower)) {
    next.provider = 'gemini'
    next.apiProtocol = 'gemini-interactions'
    next.tier = 'pro'
    next.caps = { reasoning: 9.2, coding: 9.2, chinese: 8.9, writing: 9.0, agentic: 9.2 }
    next.priceIn = 2.0
    next.priceOut = 8.0
    next.speedTps = 85
    next.contextK = 1000
  } else if (/(?:^|[^a-z0-9])(?:neon|argon)(?:$|[^a-z0-9])/i.test(lower)) {
    next.provider = 'gemini'
    next.apiProtocol = 'gemini-interactions'
    next.tier = 'flagship'
    next.caps = { reasoning: 9.7, coding: 9.6, chinese: 9.1, writing: 9.4, agentic: 9.6 }
    next.priceIn = 4.5
    next.priceOut = 18.0
    next.speedTps = 55
    next.contextK = 1000
  } else if (/(?:^|[^a-z0-9])luna(?:$|[^a-z0-9])/i.test(lower)) {
    next.provider = 'openai'
    next.apiProtocol = 'openai-responses'
    next.tier = 'lite'
    next.caps = { reasoning: 8.0, coding: 8.2, chinese: 8.1, writing: 8.0, agentic: 8.1 }
    next.priceIn = 0.4
    next.priceOut = 1.6
    next.speedTps = 125
  } else if (/(?:^|[^a-z0-9])terra(?:$|[^a-z0-9])/i.test(lower)) {
    next.provider = 'openai'
    next.apiProtocol = 'openai-responses'
    next.tier = 'pro'
    next.caps = { reasoning: 9.0, coding: 9.1, chinese: 8.6, writing: 8.8, agentic: 9.1 }
    next.priceIn = 2.0
    next.priceOut = 8.0
    next.speedTps = 80
  } else if (/(?:^|[^a-z0-9])(?:astra|sol)(?:$|[^a-z0-9])/i.test(lower)) {
    next.provider = 'openai'
    next.apiProtocol = 'openai-responses'
    next.tier = 'flagship'
    next.caps = { reasoning: 9.7, coding: 9.8, chinese: 9.0, writing: 9.3, agentic: 9.7 }
    next.priceIn = 5.0
    next.priceOut = 20.0
    next.speedTps = 52
  }
  return next
}

function candidateMatchesId(cand, rawLower, normKey) {
  const fields = [cand.clientModelId, cand.apiModel, cand.baseModelId, cand.candidateId, cand.aaRaw?.slug]
  for (const field of fields) {
    if (typeof field !== 'string' || !field) continue
    if (field.toLowerCase() === rawLower) return 'exact'
  }
  if (!normKey) return null
  for (const field of fields) {
    if (typeof field !== 'string' || !field) continue
    const baseField = field.includes('@') ? field.split('@')[0] : field
    if (normalizeModelKey(baseField) === normKey) return 'alias'
  }
  return null
}

function attachWireIdentity(cand, wireModel, catalogMatch = 'exact') {
  return {
    ...cand,
    clientModelId: wireModel,
    wireModel,
    catalogMatch,
  }
}

/**
 * Strictly scope a merged 5-dim candidate pool to the current host platform's available models.
 * Priority: explicit `availableModels` whitelist > platform/profile provider filter > global pool.
 * Unmatched whitelist model IDs are synthesized into valid 26-d `aa-5dim-v1` candidates instead of dropped.
 */
export function scopeCandidatesToPlatform({
  candidates = [],
  availableModels = null,
  profile = null,
  client = null,
  localCatalog = null,
  scope = 'platform',
  synthesizeUnknown = true,
} = {}) {
  const clientId = resolvePlatformId(client)
  const effectiveProfile = resolvePlatformProfile({ profile, client })

  if (Array.isArray(availableModels) && availableModels.length > 0) {
    const requested = []
    const seenReq = new Set()
    for (const raw of availableModels) {
      if (typeof raw !== 'string' || !modelIdentifier(raw.trim())) {
        throw new TypeError('availableModels entries must be valid model identifiers')
      }
      const trimmed = raw.trim()
      if (!seenReq.has(trimmed)) {
        seenReq.add(trimmed)
        requested.push(trimmed)
      }
    }

    const scoped = []
    const seenVariant = new Set()
    let matchedCount = 0
    let fallbackCount = 0
    const catalog = Array.isArray(localCatalog) ? localCatalog : loadLocalCatalogAll().models

    for (const wireId of requested) {
      const lower = wireId.toLowerCase()
      const norm = normalizeModelKey(wireId)
      const exactHits = []
      const aliasHits = []

      for (const cand of candidates) {
        const hit = candidateMatchesId(cand, lower, norm)
        if (hit === 'exact') exactHits.push(cand)
        else if (hit === 'alias') aliasHits.push(cand)
      }

      const hits = exactHits.length ? exactHits : aliasHits
      const matchKind = exactHits.length ? 'exact' : 'alias'

      if (hits.length) {
        matchedCount++
        for (const cand of hits) {
          const vKey = `${wireId.toLowerCase()}@${cand.effort}`
          if (seenVariant.has(vKey)) continue
          seenVariant.add(vKey)
          scoped.push(attachWireIdentity(cand, wireId, matchKind))
        }
      } else if (synthesizeUnknown) {
        fallbackCount++
        const spec = buildFallbackModelSpec(wireId, catalog)
        const synthesized = mergeLiveAndLocalCatalog({
          aaModels: [],
          localModels: [spec],
          expandLocalEfforts: true,
        }).candidates
        for (const cand of synthesized) {
          const vKey = `${wireId.toLowerCase()}@${cand.effort}`
          if (seenVariant.has(vKey)) continue
          seenVariant.add(vKey)
          scoped.push(attachWireIdentity(cand, wireId, 'fallback'))
        }
      }
    }

    const uniqueModels = [...new Set(scoped.map(c => c.wireModel))]
    return {
      candidates: scoped,
      poolInfo: {
        scopeMode: 'whitelist',
        clientId,
        profile: effectiveProfile,
        requestedModels: requested,
        matchedCount,
        fallbackCount,
        totalModels: uniqueModels.length,
        models: uniqueModels,
      },
    }
  }

  if (scope !== 'global' && effectiveProfile && effectiveProfile !== 'all') {
    const matcher = PROFILE_MATCHERS[effectiveProfile]
    const filtered = candidates
      .filter(matcher)
      .map(c => attachWireIdentity(c, c.clientModelId ?? c.apiModel ?? c.baseModelId, c.catalogMatch ?? 'exact'))
    const uniqueModels = [...new Set(filtered.map(c => c.wireModel))]
    return {
      candidates: filtered,
      poolInfo: {
        scopeMode: 'platform-profile',
        clientId,
        profile: effectiveProfile,
        requestedModels: null,
        matchedCount: uniqueModels.length,
        fallbackCount: 0,
        totalModels: uniqueModels.length,
        models: uniqueModels,
      },
    }
  }

  const normalized = candidates.map(c =>
    attachWireIdentity(c, c.clientModelId ?? c.apiModel ?? c.baseModelId, c.catalogMatch ?? 'exact')
  )
  const uniqueModels = [...new Set(normalized.map(c => c.wireModel))]
  return {
    candidates: normalized,
    poolInfo: {
      scopeMode: 'global',
      clientId,
      profile: effectiveProfile ?? 'all',
      requestedModels: null,
      matchedCount: uniqueModels.length,
      fallbackCount: 0,
      totalModels: uniqueModels.length,
      models: uniqueModels,
    },
  }
}

/**
 * Filter a scoped candidate pool to ONLY the single locked model, and ensure all supported
 * effort variants (`low`, `medium`, `high`, `max`) exist so follow-up turns can adjust effort
 * dynamically while strictly keeping the session on one model.
 */
export function expandEffortVariantsForLockedModel(candidates, lockedWireModel, { localCatalog = null } = {}) {
  const lower = String(lockedWireModel || '').trim().toLowerCase()
  const norm = normalizeModelKey(lockedWireModel)
  let matches = candidates.filter(c => candidateMatchesId(c, lower, norm) !== null)

  if (!matches.length) {
    const spec = buildFallbackModelSpec(lockedWireModel, localCatalog)
    matches = mergeLiveAndLocalCatalog({
      aaModels: [],
      localModels: [spec],
      expandLocalEfforts: true,
    }).candidates.map(c => attachWireIdentity(c, lockedWireModel, 'fallback'))
  } else {
    matches = matches.map(c => attachWireIdentity(c, lockedWireModel, c.catalogMatch ?? 'exact'))
  }

  const base = matches.find(c => c.effort === 'medium') ?? matches.find(c => c.effort === 'high') ?? matches[0]
  const supportsEffort = Boolean(base.isReasoningModel || base.effort !== 'medium' || matches.length > 1)
  if (!supportsEffort) return [base]

  const byEffort = new Map()
  for (const c of matches) {
    const key = c.effort === 'xhigh' ? 'max' : c.effort
    if (!byEffort.has(key)) byEffort.set(key, c)
  }

  const refEffort = base.effort || 'medium'
  const refQ = EFFORT_QUAL_DELTA[refEffort] ?? 0
  const refCostMult = EFFORT_COST_MULT[refEffort] ?? 1.35
  const refTimeMult = EFFORT_TIME_MULT[refEffort] ?? 1.45

  const out = []
  for (const eff of EFFORT_LEVELS) {
    const existing = byEffort.get(eff)
    if (existing) {
      out.push(existing)
      continue
    }
    const qDelta = (EFFORT_QUAL_DELTA[eff] ?? 0) - refQ
    const costRatio = (EFFORT_COST_MULT[eff] ?? 1.35) / refCostMult
    const timeRatio = (EFFORT_TIME_MULT[eff] ?? 1.45) / refTimeMult
    const m = base.metrics || {}
    const nextMetrics = {
      ...m,
      intelligenceNorm: clamp((m.intelligenceNorm ?? 0.65) + qDelta, 0.1, 1.0),
      codingNorm: clamp((m.codingNorm ?? m.intelligenceNorm ?? 0.65) + qDelta * 1.1, 0.1, 1.0),
      agenticNorm: clamp((m.agenticNorm ?? m.intelligenceNorm ?? 0.65) + qDelta * 1.15, 0.1, 1.0),
      reasoningNorm: clamp((m.reasoningNorm ?? m.intelligenceNorm ?? 0.65) + qDelta * 1.25, 0.1, 1.0),
      writingNorm: clamp((m.writingNorm ?? m.intelligenceNorm ?? 0.65) + qDelta * 0.6, 0.1, 1.0),
      chineseNorm: clamp((m.chineseNorm ?? m.intelligenceNorm ?? 0.65) + qDelta * 0.5, 0.1, 1.0),
      effectiveTaskCost: Number(Math.max(0.01, (m.effectiveTaskCost ?? 1.0) * costRatio).toFixed(4)),
      timePerTaskSeconds: Number(Math.max(0.5, (m.timePerTaskSeconds ?? 10.0) * timeRatio).toFixed(2)),
    }
    const nextDimensions = {
      ...base.dimensions,
      intelligence: {
        ...base.dimensions?.intelligence,
        intelligenceNorm: Number(nextMetrics.intelligenceNorm.toFixed(4)),
        codingNorm: Number(nextMetrics.codingNorm.toFixed(4)),
        agenticNorm: Number(nextMetrics.agenticNorm.toFixed(4)),
        reasoningNorm: Number(nextMetrics.reasoningNorm.toFixed(4)),
        writingNorm: Number(nextMetrics.writingNorm.toFixed(4)),
        chineseNorm: Number(nextMetrics.chineseNorm.toFixed(4)),
      },
      performance: {
        ...base.dimensions?.performance,
        effort: eff,
        timePerTaskSeconds: nextMetrics.timePerTaskSeconds,
      },
      economics: {
        ...base.dimensions?.economics,
        effectiveTaskCost: nextMetrics.effectiveTaskCost,
      },
    }
    const derived = {
      ...base,
      candidateId: `${base.baseModelId}@${eff}`,
      name: `${base.baseModelId} (${eff})`,
      effort: eff,
      metrics: nextMetrics,
      dimensions: nextDimensions,
    }
    derived.features = candidateFeatureVector(derived)
    out.push(derived)
  }

  return out
}

/**
 * Map canonical router effort (`low | medium | high | xhigh | max`) to a wire protocol's accepted value.
 */
export function mapEffortForProtocol(effort, protocol = 'openai-responses') {
  if (!effort) return null
  const e = String(effort).toLowerCase()
  if (protocol === 'openai-responses' || protocol === 'codex') {
    return e === 'max' ? 'xhigh' : e
  }
  if (protocol === 'anthropic' || protocol === 'claude-code') {
    return e === 'xhigh' ? 'max' : e
  }
  if (protocol === 'openai-chat') {
    return (e === 'max' || e === 'xhigh') ? 'high' : e
  }
  return e
}

/**
 * Map a winning 5-dim recommendation to concrete host-platform dispatch metadata.
 */
export function buildPlatformDispatch(topRec, { client = null, profile = null, protocol = null, safetyCritical = false } = {}) {
  if (!topRec) return null
  const platform = resolvePlatformId(client)
  const wireModel = topRec.clientModelId || topRec.wireModel || topRec.apiModel || topRec.modelId
  const canonicalEffort = topRec.effort || 'medium'

  if (platform === 'codex' || profile === 'openai') {
    const reasoningEffort = mapEffortForProtocol(canonicalEffort, 'openai-responses')
    return {
      platform: 'codex',
      wireModel,
      effort: canonicalEffort,
      reasoningEffort,
      proxyCompatible: true,
      oneModelPerSession: true,
      cliArgs: ['-m', wireModel, '-c', `model_reasoning_effort="${reasoningEffort}"`],
    }
  }

  if (platform === 'antigravity') {
    const isHeavy = safetyCritical || topRec.tier === 'flagship' || ['high', 'xhigh', 'max'].includes(canonicalEffort)
    const isLight = !safetyCritical && topRec.tier === 'lite' && ['low', 'medium'].includes(canonicalEffort)
    const subagentModel = isHeavy ? 'pro' : isLight ? 'flash_lite' : 'flash'
    const recommendedTierLabel = isHeavy ? 'Neon / Flagship' : isLight ? 'Hydrogen / Lite' : 'Carbon / Balanced'
    return {
      platform: 'antigravity',
      wireModel,
      effort: canonicalEffort,
      subagentModel,
      recommendedTierLabel,
      proxyCompatible: false,
      oneModelPerSession: true,
      note: 'Antigravity 主对话使用官方 OAuth 通道；对话内可通过 invoke_subagent(Model=subagentModel) 派发，或将 OpenAI/Anthropic 兼容客户端接入 auto-proxy。',
    }
  }

  if (platform === 'claude-code' || profile === 'claude') {
    const anthropicEffort = mapEffortForProtocol(canonicalEffort, 'anthropic')
    const subagentModel = (safetyCritical || topRec.tier === 'flagship') ? 'opus' : topRec.tier === 'lite' ? 'haiku' : 'sonnet'
    return {
      platform: 'claude-code',
      wireModel,
      effort: canonicalEffort,
      anthropicEffort,
      subagentModel,
      proxyCompatible: true,
      oneModelPerSession: true,
    }
  }

  const mappedEffort = mapEffortForProtocol(canonicalEffort, protocol || 'openai-responses')
  return {
    platform: platform || profile || 'generic',
    wireModel,
    effort: canonicalEffort,
    protocolEffort: mappedEffort,
    proxyCompatible: true,
    oneModelPerSession: true,
  }
}
