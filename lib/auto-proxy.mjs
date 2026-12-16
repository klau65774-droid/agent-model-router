// Zero-dependency local loopback Grok-Auto HTTP proxy.
// Routes Turn 1 of each conversation across the current platform's available model pool
// using the 5-Dimension + optional INT8 ONNX Cross-Attention engine (~14ms), locks that ONE
// model for the entire session (protecting prompt prefix cache), and on subsequent user
// follow-up turns adapts ONLY the locked model's reasoning effort.
// Strictly binds to loopback (127.0.0.1 / localhost / ::1) and never logs or persists
// Authorization headers, API keys, prompts, or responses.

import { createHash } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { AADualChannelClient } from './aa-client.mjs'
import { loadLocalCatalogAll, mergeLiveAndLocalCatalog } from './aa-merger.mjs'
import { recommendJoint } from './joint-recommender.mjs'
import { rewriteRequestBody } from './lock-proxy.mjs'
import { LocalSidecar } from './mcp-live-session.mjs'
import { createNeuralScorerClient } from './neural-scorer-client.mjs'
import {
  expandEffortVariantsForLockedModel,
  filterChatModelIds,
  mapEffortForProtocol,
  resolvePlatformId,
  resolvePlatformProfile,
  scopeCandidatesToPlatform,
} from './platform-pool.mjs'

const VALID_PROTOCOLS = ['openai-responses', 'openai-chat', 'anthropic', 'auto']
const VALID_ROUTING_MODES = ['session-model-lock', 'session-strict']
const VALID_ROUTE_WHEN = ['always', 'auto-alias']
const VALID_NEURAL_MODES = ['auto', 'local-onnx', 'external', 'off']
const DEFAULT_AUTO_ALIASES = ['auto', 'amr-auto', 'router-auto']
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024
const SESSION_TTL_MS = 2 * 60 * 60 * 1000
const MAX_SESSIONS = 512
const MAX_RESPONSE_ID_LINKS = 1024
const DISCOVERY_CACHE_TTL_MS = 10 * 60 * 1000

const HARNESS_BLOCK_PATTERNS = [
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<permissions\s+instructions>[\s\S]*?<\/permissions\s+instructions>/gi,
  /<collaboration_mode>[\s\S]*?<\/collaboration_mode>/gi,
  /<skills_instructions>[\s\S]*?<\/skills_instructions>/gi,
  /<user_instructions>[\s\S]*?<\/user_instructions>/gi,
  /<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
  /<AGENTS\.md>[\s\S]*?<\/AGENTS\.md>/gi,
]

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

function sha256Short(text) {
  return createHash('sha256').update(String(text || '')).digest('hex').slice(0, 32)
}

function detectWireProtocol(pathname, body, configuredProtocol = 'auto') {
  if (configuredProtocol && configuredProtocol !== 'auto') return configuredProtocol
  const p = String(pathname || '').toLowerCase()
  if (p.includes('/messages')) return 'anthropic'
  if (p.includes('/chat/completions')) return 'openai-chat'
  if (p.includes('/responses')) return 'openai-responses'
  if (isPlainObject(body?.reasoning) || Array.isArray(body?.input) || typeof body?.input === 'string') {
    return 'openai-responses'
  }
  if (body?.anthropic_version || isPlainObject(body?.thinking)) return 'anthropic'
  return 'openai-chat'
}

function stripHarnessWrappers(text) {
  let out = String(text || '')
  for (const re of HARNESS_BLOCK_PATTERNS) {
    out = out.replace(re, ' ')
  }
  out = out.trim()
  // Codex CLI injects `# AGENTS.md instructions for ...` as a standalone user prelude item.
  if (/^#\s*AGENTS\.md\s+instructions\b/i.test(out)) return ''
  return out
}

function extractTextAndVisionFromContent(content, protocol) {
  let hasImage = false
  let rawChars = 0
  if (typeof content === 'string') {
    rawChars += content.length
    return { text: stripHarnessWrappers(content), hasImage, rawChars }
  }
  if (!Array.isArray(content)) return { text: '', hasImage, rawChars }

  const parts = []
  for (const part of content) {
    if (typeof part === 'string') {
      rawChars += part.length
      parts.push(part)
      continue
    }
    if (!isPlainObject(part)) continue
    const t = String(part.type || '').toLowerCase()
    if (t === 'input_image' || t === 'image_url' || t === 'image') {
      hasImage = true
      continue
    }
    if (protocol === 'anthropic' && t === 'tool_result') {
      if (typeof part.content === 'string') rawChars += part.content.length
      continue
    }
    if (typeof part.text === 'string' && (t === '' || t === 'text' || t === 'input_text')) {
      rawChars += part.text.length
      parts.push(part.text)
    }
  }
  return { text: stripHarnessWrappers(parts.join('\n')), hasImage, rawChars }
}

/**
 * Extract the first real user prompt, the latest real user prompt, multimodal signals,
 * and a stable system-prefix hash from OpenAI Responses, OpenAI Chat, or Anthropic payloads.
 */
export function extractProxyPrompt(body, protocol = 'auto', pathname = '') {
  if (!isPlainObject(body)) {
    return { routable: false, protocol: 'openai-chat', firstPrompt: '', latestPrompt: '', userTurnCount: 0, hasImage: false, approxInputTokens: 0, systemHash: '' }
  }
  const resolvedProtocol = detectWireProtocol(pathname, body, protocol)
  const hasPayload = Object.hasOwn(body, 'model') && (
    body.input !== undefined || Array.isArray(body.messages)
  )
  if (!hasPayload) {
    return { routable: false, protocol: resolvedProtocol, firstPrompt: '', latestPrompt: '', userTurnCount: 0, hasImage: false, approxInputTokens: 0, systemHash: '' }
  }

  const userPrompts = []
  let hasImage = false
  let totalChars = 0
  let systemText = ''

  if (resolvedProtocol === 'openai-responses') {
    if (typeof body.instructions === 'string') {
      systemText = body.instructions.slice(0, 512)
      totalChars += body.instructions.length
    }
    if (typeof body.input === 'string') {
      totalChars += body.input.length
      const cleaned = stripHarnessWrappers(body.input)
      if (cleaned) userPrompts.push(cleaned)
    } else if (Array.isArray(body.input)) {
      for (const item of body.input) {
        if (typeof item === 'string') {
          totalChars += item.length
          const cleaned = stripHarnessWrappers(item)
          if (cleaned) userPrompts.push(cleaned)
          continue
        }
        if (!isPlainObject(item)) continue
        const role = String(item.role || '').toLowerCase()
        if (role === 'system' || role === 'developer') {
          const extracted = extractTextAndVisionFromContent(item.content, resolvedProtocol)
          totalChars += extracted.rawChars
          if (!systemText && extracted.text) systemText = extracted.text.slice(0, 512)
          continue
        }
        if (role === 'user') {
          const extracted = extractTextAndVisionFromContent(item.content, resolvedProtocol)
          totalChars += extracted.rawChars
          if (extracted.hasImage) hasImage = true
          if (extracted.text) userPrompts.push(extracted.text)
          continue
        }
        // Account for assistant/tool output length toward context estimate
        if (typeof item.output === 'string') totalChars += item.output.length
        else if (typeof item.content === 'string') totalChars += item.content.length
        else if (Array.isArray(item.content)) {
          totalChars += extractTextAndVisionFromContent(item.content, resolvedProtocol).rawChars
        }
      }
    }
  } else {
    if (typeof body.system === 'string') {
      systemText = body.system.slice(0, 512)
      totalChars += body.system.length
    } else if (Array.isArray(body.system)) {
      const s = extractTextAndVisionFromContent(body.system, resolvedProtocol)
      systemText = s.text.slice(0, 512)
      totalChars += s.rawChars
    }
    if (Array.isArray(body.messages)) {
      for (const msg of body.messages) {
        if (!isPlainObject(msg)) continue
        const role = String(msg.role || '').toLowerCase()
        const extracted = extractTextAndVisionFromContent(msg.content, resolvedProtocol)
        totalChars += extracted.rawChars
        if (role === 'system' || role === 'developer') {
          if (!systemText && extracted.text) systemText = extracted.text.slice(0, 512)
          continue
        }
        if (role === 'user') {
          if (extracted.hasImage) hasImage = true
          if (extracted.text) userPrompts.push(extracted.text)
        }
      }
    }
  }

  return {
    routable: true,
    protocol: resolvedProtocol,
    firstPrompt: userPrompts[0] || '',
    latestPrompt: userPrompts.length ? userPrompts[userPrompts.length - 1] : '',
    userTurnCount: userPrompts.length,
    hasImage,
    approxInputTokens: Math.ceil(totalChars / 3.5),
    systemHash: sha256Short(systemText),
  }
}

function buildTargetPath(upstreamUrl, reqUrl) {
  const basePath = upstreamUrl.pathname.replace(/\/+$/, '')
  const reqPath = reqUrl.pathname || '/'
  if (basePath && (reqPath === basePath || reqPath.startsWith(`${basePath}/`))) {
    return `${reqPath}${reqUrl.search}`
  }
  return `${basePath}${reqPath}${reqUrl.search}`
}

function pruneMapLru(map, maxSize, ttlMs = null) {
  const now = Date.now()
  if (ttlMs !== null) {
    for (const [k, v] of map) {
      if (v && typeof v === 'object' && v.updatedAt && now - v.updatedAt > ttlMs) {
        map.delete(k)
      }
    }
  }
  while (map.size > maxSize) {
    const oldest = map.keys().next().value
    map.delete(oldest)
  }
}

function extractResponseIdFromChunk(chunkStr) {
  // Match OpenAI Responses API IDs (`"id":"resp_..."`) regardless of key ordering
  const m = chunkStr.match(/"id"\s*:\s*"(resp_[A-Za-z0-9_-]{6,120})"/)
  return m ? m[1] : null
}

/**
 * Create a local loopback Grok-Auto proxy that:
 *  - On Turn 1 of a session: routes `(model, effort)` within the current platform's available model pool
 *    and pins that ONE model for the session.
 *  - On Turn 2+ follow-up prompts in the same session: keeps the Turn-1 model strictly locked and
 *    dynamically adapts ONLY the reasoning effort to match the supplementary prompt.
 */
export function createAutoProxy({
  upstream,
  host = '127.0.0.1',
  port = 0,
  protocol = 'auto',
  routingMode = 'session-model-lock',
  routeWhen = 'always',
  autoAliases = DEFAULT_AUTO_ALIASES,
  client = null,
  profile = null,
  availableModels = null,
  discoverModels = false,
  aaClient = null,
  aaOptions = null,
  aaChannel = 'auto',
  localModels = null,
  neuralMode = 'auto',
  neuralUrl = process.env.AMR_NEURAL_URL || null,
  neuralScorer = null,
  neuralWeight = 0.65,
  preferences = null,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  fetchImpl = null,
} = {}) {
  if (typeof upstream !== 'string' || !upstream.trim()) {
    throw new TypeError('upstream URL is required (e.g. https://api.openai.com/v1)')
  }
  let upstreamUrl
  try {
    upstreamUrl = new URL(upstream.trim())
  } catch {
    throw new TypeError('Invalid upstream URL')
  }
  if (upstreamUrl.protocol !== 'http:' && upstreamUrl.protocol !== 'https:') {
    throw new TypeError('upstream URL must use http: or https:')
  }
  if (!isLoopbackHost(host)) {
    throw new TypeError('Auto proxy only binds to loopback addresses (127.0.0.1 / localhost / ::1)')
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new TypeError('port must be an integer between 0 and 65535')
  }
  if (!VALID_PROTOCOLS.includes(protocol)) {
    throw new TypeError(`protocol must be one of: ${VALID_PROTOCOLS.join(', ')}`)
  }
  if (!VALID_ROUTING_MODES.includes(routingMode)) {
    throw new TypeError(`routingMode must be one of: ${VALID_ROUTING_MODES.join(', ')}`)
  }
  if (!VALID_ROUTE_WHEN.includes(routeWhen)) {
    throw new TypeError(`routeWhen must be one of: ${VALID_ROUTE_WHEN.join(', ')}`)
  }
  if (!VALID_NEURAL_MODES.includes(neuralMode)) {
    throw new TypeError(`neuralMode must be one of: ${VALID_NEURAL_MODES.join(', ')}`)
  }

  const normalizedAliases = new Set(
    (Array.isArray(autoAliases) && autoAliases.length ? autoAliases : DEFAULT_AUTO_ALIASES)
      .map(s => String(s || '').trim().toLowerCase())
      .filter(Boolean)
  )
  const effectiveClient = resolvePlatformId(client)
  const effectiveProfile = resolvePlatformProfile({ profile, client })
  const effectiveLocalCatalog = Array.isArray(localModels) ? localModels : loadLocalCatalogAll().models
  const aa = aaClient || (aaChannel === 'offline' ? null : new AADualChannelClient({
    preferChannel: aaChannel,
    ...(aaOptions || {}),
  }))

  let externalScorer = typeof neuralScorer === 'function' ? neuralScorer : null
  if (!externalScorer && neuralUrl && ['auto', 'external'].includes(neuralMode)) {
    externalScorer = createNeuralScorerClient({
      baseUrl: neuralUrl,
      ...(fetchImpl ? { fetchImpl } : {}),
    })
  }
  if (neuralMode === 'external' && !externalScorer) {
    throw new TypeError('neuralUrl, neuralScorer, or AMR_NEURAL_URL is required when neuralMode is external')
  }
  const sidecar = (!externalScorer && (neuralMode === 'auto' || neuralMode === 'local-onnx'))
    ? new LocalSidecar()
    : null

  const sessions = new Map()
  const responseIdToSession = new Map()
  const recentDecisions = []
  let discoveredModels = null
  let discoveredAt = 0
  let discoveryInflight = null
  let lastPoolInfo = null
  let lastNeuralStatus = { active: false, mode: neuralMode, reason: neuralMode === 'off' ? 'off' : 'not_started' }
  let cachedMerged = null
  let cachedMergedAt = 0

  const stats = {
    totalRequests: 0,
    routedRequests: 0,
    pinnedSessions: 0,
    effortAdaptedRequests: 0,
    cacheHitRequests: 0,
    passthroughRequests: 0,
    fallbackRequests: 0,
    startedAt: new Date().toISOString(),
  }

  function recordDecision(entry) {
    recentDecisions.push(entry)
    if (recentDecisions.length > 20) recentDecisions.shift()
  }

  async function maybeDiscoverUpstreamModels(reqHeaders) {
    if (!discoverModels || (Array.isArray(availableModels) && availableModels.length > 0)) {
      return null
    }
    if (discoveredModels && Date.now() - discoveredAt < DISCOVERY_CACHE_TTL_MS) {
      return discoveredModels
    }
    if (discoveryInflight) return discoveryInflight

    discoveryInflight = (async () => {
      try {
        const doFetch = fetchImpl || globalThis.fetch
        if (typeof doFetch !== 'function') return null
        const base = upstreamUrl.href.replace(/\/+$/, '')
        const modelsUrl = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`
        const headers = { accept: 'application/json' }
        if (reqHeaders.authorization) headers.authorization = reqHeaders.authorization
        if (reqHeaders['x-api-key']) headers['x-api-key'] = reqHeaders['x-api-key']
        if (reqHeaders['anthropic-version']) headers['anthropic-version'] = reqHeaders['anthropic-version']

        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), 2500)
        timer.unref?.()
        try {
          const resp = await doFetch(modelsUrl, { method: 'GET', headers, signal: ctrl.signal })
          if (!resp.ok) return null
          const json = await resp.json()
          const rawList = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : []
          const filtered = filterChatModelIds(rawList)
          if (filtered.length) {
            discoveredModels = filtered
            discoveredAt = Date.now()
            return discoveredModels
          }
          return null
        } finally {
          clearTimeout(timer)
        }
      } catch {
        return null
      } finally {
        discoveryInflight = null
      }
    })()

    return discoveryInflight
  }

  async function loadScopedCandidates(reqHeaders) {
    const now = Date.now()
    if (!cachedMerged || now - cachedMergedAt > 60_000) {
      let aaModels = []
      if (aa) {
        try {
          // Never stall a live request on cold network sync; use cached snapshot or fast SWR
          const snap = await aa.getSnapshot({ allowStaleWhileRevalidate: true })
          aaModels = snap.snapshot?.models || []
        } catch {
          aaModels = []
        }
      }
      cachedMerged = mergeLiveAndLocalCatalog({
        aaModels,
        localModels: effectiveLocalCatalog,
        expandLocalEfforts: true,
      })
      cachedMergedAt = now
    }

    const activeWhitelist = (Array.isArray(availableModels) && availableModels.length > 0)
      ? availableModels
      : await maybeDiscoverUpstreamModels(reqHeaders)

    const scoped = scopeCandidatesToPlatform({
      candidates: cachedMerged.candidates,
      availableModels: activeWhitelist,
      profile: effectiveProfile,
      client: effectiveClient || client,
      localCatalog: effectiveLocalCatalog,
      scope: 'platform',
    })
    lastPoolInfo = scoped.poolInfo
    return scoped
  }

  async function resolveNeuralScorer() {
    if (neuralMode === 'off') return null
    if (externalScorer) return externalScorer
    if (!sidecar) return null
    const ready = await sidecar.start()
    if (ready?.scorer) return ready.scorer
    lastNeuralStatus = { active: false, mode: neuralMode, reason: ready?.reason || 'neural_unavailable' }
    return null
  }

  function deriveSessionKey(reqHeaders, body, extracted) {
    const explicitHeader =
      reqHeaders['x-amr-session-id'] ||
      reqHeaders['x-codex-session-id'] ||
      reqHeaders['conversation_id'] ||
      reqHeaders['session_id']
    if (typeof explicitHeader === 'string' && explicitHeader.trim()) {
      return `hdr:${sha256Short(explicitHeader.trim())}`
    }
    if (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.trim()) {
      return `pck:${sha256Short(body.prompt_cache_key.trim())}`
    }
    if (typeof body.previous_response_id === 'string' && body.previous_response_id.trim()) {
      const linked = responseIdToSession.get(body.previous_response_id.trim())
      if (linked) return linked
      return `prev:${sha256Short(body.previous_response_id.trim())}`
    }
    const seed = `${extracted.protocol}|${extracted.systemHash}|${extracted.firstPrompt.slice(0, 2048)}`
    return `fp:${sha256Short(seed)}`
  }

  async function routeOutgoingBody(body, reqHeaders, pathname) {
    const t0 = performance.now()
    const extracted = extractProxyPrompt(body, protocol, pathname)
    if (!extracted.routable) {
      return { action: 'passthrough', reason: 'not_routable' }
    }

    const incomingModel = String(body.model || '').trim().toLowerCase()
    if (routeWhen === 'auto-alias' && !normalizedAliases.has(incomingModel)) {
      return { action: 'passthrough', reason: 'explicit_model_passthrough' }
    }

    const sKey = deriveSessionKey(reqHeaders, body, extracted)
    pruneMapLru(sessions, MAX_SESSIONS, SESSION_TTL_MS)
    const existing = sessions.get(sKey) || null
    const latestPrompt = extracted.latestPrompt || extracted.firstPrompt
    const latestHash = sha256Short(latestPrompt)

    // Same session + (no new user follow-up prompt OR strict lock mode) -> instant O(1) hold
    if (existing && (routingMode === 'session-strict' || !latestPrompt || latestHash === existing.lastUserPromptHash)) {
      existing.updatedAt = Date.now()
      stats.cacheHitRequests++
      const rewritten = rewriteRequestBody(body, {
        model: existing.wireModel,
        effort: existing.isReasoningModel ? existing.protocolEffort : null,
        protocol: extracted.protocol,
        pathname,
      })
      const routeMs = Number((performance.now() - t0).toFixed(2))
      recordDecision({
        timestamp: new Date().toISOString(),
        model: existing.wireModel,
        effort: existing.protocolEffort,
        engine: 'session-lock-cache',
        task: existing.lastTask,
        lockAction: 'held',
        routeMs,
      })
      return {
        action: 'routed',
        lockAction: 'held',
        sessionKey: sKey,
        protocol: extracted.protocol,
        wireModel: existing.wireModel,
        effort: existing.protocolEffort,
        engine: 'session-lock-cache',
        routeMs,
        body: rewritten.body,
      }
    }

    const scoped = await loadScopedCandidates(reqHeaders)
    if (!scoped.candidates.length) {
      return { action: 'fallback', reason: 'empty_platform_pool' }
    }

    const reqPrefs = {
      ...(isPlainObject(preferences) ? preferences : {}),
      ...(extracted.hasImage ? { needVision: true } : {}),
      ...(extracted.approxInputTokens > 64_000
        ? { minContextK: Math.max(preferences?.minContextK || 0, Math.ceil((extracted.approxInputTokens * 1.35) / 1000)) }
        : {}),
    }
    const scorer = await resolveNeuralScorer()

    // Turn 2+ in an existing session: NEVER change the model; re-evaluate ONLY effort!
    if (existing) {
      if (!existing.isReasoningModel) {
        existing.lastUserPromptHash = latestHash
        existing.updatedAt = Date.now()
        stats.cacheHitRequests++
        const rewritten = rewriteRequestBody(body, {
          model: existing.wireModel,
          effort: null,
          protocol: extracted.protocol,
          pathname,
        })
        const routeMs = Number((performance.now() - t0).toFixed(2))
        return {
          action: 'routed',
          lockAction: 'held',
          sessionKey: sKey,
          protocol: extracted.protocol,
          wireModel: existing.wireModel,
          effort: null,
          engine: 'session-lock-fixed-effort',
          routeMs,
          body: rewritten.body,
        }
      }

      const effortVariants = expandEffortVariantsForLockedModel(scoped.candidates, existing.wireModel, {
        localCatalog: effectiveLocalCatalog,
      })
      const report = await recommendJoint({
        prompt: latestPrompt,
        preferences: reqPrefs,
        candidates: effortVariants,
        topK: 4,
        maxPerFamily: 4,
        neuralScorer: scorer,
        // Cap neural blend on single-model effort adaptation to avoid min-max stretching tiny intra-model deltas
        neuralWeight: Math.min(neuralWeight, 0.35),
      })

      if (!report.ok || !report.recommendations?.length) {
        // Fail-safe: stay on locked model + previous effort
        const rewritten = rewriteRequestBody(body, {
          model: existing.wireModel,
          effort: existing.protocolEffort,
          protocol: extracted.protocol,
          pathname,
        })
        return {
          action: 'routed',
          lockAction: 'held',
          sessionKey: sKey,
          protocol: extracted.protocol,
          wireModel: existing.wireModel,
          effort: existing.protocolEffort,
          engine: 'session-lock-fallback',
          routeMs: Number((performance.now() - t0).toFixed(2)),
          body: rewritten.body,
        }
      }

      const top = report.recommendations[0]
      const nextProtocolEffort = mapEffortForProtocol(top.effort, extracted.protocol)
      const effortChanged = nextProtocolEffort !== existing.protocolEffort
      existing.canonicalEffort = top.effort
      existing.protocolEffort = nextProtocolEffort
      existing.lastUserPromptHash = latestHash
      existing.lastTask = report.profile?.taskType ?? existing.lastTask
      existing.turnCount++
      existing.updatedAt = Date.now()
      stats.routedRequests++
      stats.effortAdaptedRequests++
      lastNeuralStatus = {
        active: Boolean(report.neuralStatus?.active),
        mode: neuralMode,
        latencyMs: report.neuralStatus?.latencyMs ?? null,
        reason: report.neuralStatus?.reason ?? null,
      }

      const rewritten = rewriteRequestBody(body, {
        model: existing.wireModel,
        effort: nextProtocolEffort,
        protocol: extracted.protocol,
        pathname,
      })
      const routeMs = Number((performance.now() - t0).toFixed(2))
      recordDecision({
        timestamp: new Date().toISOString(),
        model: existing.wireModel,
        effort: nextProtocolEffort,
        effortChanged,
        engine: report.engine,
        task: existing.lastTask,
        lockAction: effortChanged ? 'effort-adapted' : 'held',
        routeMs,
      })
      return {
        action: 'routed',
        lockAction: effortChanged ? 'effort-adapted' : 'held',
        sessionKey: sKey,
        protocol: extracted.protocol,
        wireModel: existing.wireModel,
        effort: nextProtocolEffort,
        engine: report.engine,
        routeMs,
        body: rewritten.body,
      }
    }

    // Turn 1 of a new session: route across the platform's available model pool and PIN the model!
    const report = await recommendJoint({
      prompt: latestPrompt || 'general assistant request',
      preferences: reqPrefs,
      candidates: scoped.candidates,
      topK: 3,
      maxPerFamily: 1,
      neuralScorer: scorer,
      neuralWeight,
    })

    if (!report.ok || !report.recommendations?.length) {
      return { action: 'fallback', reason: report.error || 'no_eligible_candidates' }
    }

    const top = report.recommendations[0]
    const wireModel = top.clientModelId || top.apiModel || top.modelId
    const isReasoningModel = Boolean(top.isReasoningModel)
    const protocolEffort = isReasoningModel ? mapEffortForProtocol(top.effort, extracted.protocol) : null

    sessions.set(sKey, {
      sessionKey: sKey,
      wireModel,
      canonicalEffort: top.effort,
      protocolEffort,
      isReasoningModel,
      tier: top.tier,
      lastUserPromptHash: latestHash,
      lastTask: report.profile?.taskType ?? 'knowledge',
      turnCount: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    stats.routedRequests++
    stats.pinnedSessions++
    lastNeuralStatus = {
      active: Boolean(report.neuralStatus?.active),
      mode: neuralMode,
      latencyMs: report.neuralStatus?.latencyMs ?? null,
      reason: report.neuralStatus?.reason ?? null,
    }

    const rewritten = rewriteRequestBody(body, {
      model: wireModel,
      effort: protocolEffort,
      protocol: extracted.protocol,
      pathname,
    })
    const routeMs = Number((performance.now() - t0).toFixed(2))
    recordDecision({
      timestamp: new Date().toISOString(),
      model: wireModel,
      effort: protocolEffort,
      engine: report.engine,
      task: report.profile?.taskType ?? 'knowledge',
      lockAction: 'pinned',
      routeMs,
    })
    return {
      action: 'routed',
      lockAction: 'pinned',
      sessionKey: sKey,
      protocol: extracted.protocol,
      wireModel,
      effort: protocolEffort,
      engine: report.engine,
      routeMs,
      body: rewritten.body,
    }
  }

  const transport = upstreamUrl.protocol === 'https:' ? https : http

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${host}`)

    if (req.method === 'GET' && reqUrl.pathname === '/__amr/status') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({
        status: 'ok',
        mode: 'auto',
        routingMode,
        routeWhen,
        autoAliases: [...normalizedAliases],
        protocol,
        oneModelPerSession: true,
        activeSessions: sessions.size,
        platformPool: lastPoolInfo || {
          scopeMode: Array.isArray(availableModels) && availableModels.length ? 'whitelist' : effectiveProfile ? 'platform-profile' : 'global',
          clientId: effectiveClient,
          profile: effectiveProfile ?? 'all',
          models: Array.isArray(availableModels) ? availableModels : null,
        },
        neural: lastNeuralStatus,
        stats,
        recentDecisions,
      }, null, 2))
      return
    }

    if (req.method === 'POST' && reqUrl.pathname === '/__amr/reset-sessions') {
      const cleared = sessions.size
      sessions.clear()
      responseIdToSession.clear()
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: true, clearedSessions: cleared }))
      return
    }

    stats.totalRequests++
    const chunks = []
    let bytes = 0
    let tooLarge = false

    req.on('data', chunk => {
      bytes += chunk.length
      if (bytes > maxBodyBytes) {
        tooLarge = true
        return
      }
      chunks.push(chunk)
    })

    req.on('end', async () => {
      if (tooLarge) {
        if (!res.headersSent) {
          res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: 'Request payload exceeds proxy inspection limit' }))
        }
        return
      }

      const rawBuf = Buffer.concat(chunks)
      const contentType = String(req.headers['content-type'] || '').toLowerCase()
      let outboundBuf = rawBuf
      let routeMeta = null

      if (req.method === 'POST' && rawBuf.length > 0 && contentType.includes('application/json')) {
        try {
          const parsed = JSON.parse(rawBuf.toString('utf8'))
          const decision = await routeOutgoingBody(parsed, req.headers, reqUrl.pathname)
          if (decision.action === 'routed') {
            outboundBuf = Buffer.from(JSON.stringify(decision.body), 'utf8')
            routeMeta = decision
          } else if (decision.action === 'fallback') {
            stats.fallbackRequests++
          } else {
            stats.passthroughRequests++
          }
        } catch {
          stats.fallbackRequests++
        }
      } else {
        stats.passthroughRequests++
      }

      const targetPath = buildTargetPath(upstreamUrl, reqUrl)
      const headers = { ...req.headers, host: upstreamUrl.host }
      delete headers['content-length']
      delete headers['transfer-encoding']
      delete headers['connection']
      if (outboundBuf.length > 0) {
        headers['content-length'] = String(outboundBuf.length)
      }

      const upstreamReq = transport.request(
        {
          protocol: upstreamUrl.protocol,
          hostname: upstreamUrl.hostname,
          port: upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80),
          method: req.method,
          path: targetPath,
          headers,
        },
        (upstreamRes) => {
          const respHeaders = { ...upstreamRes.headers }
          if (routeMeta) {
            respHeaders['x-amr-routed-model'] = routeMeta.wireModel
            respHeaders['x-amr-routed-effort'] = routeMeta.effort || 'none'
            respHeaders['x-amr-session-lock'] = routeMeta.lockAction
            respHeaders['x-amr-route-engine'] = routeMeta.engine
            respHeaders['x-amr-route-ms'] = String(routeMeta.routeMs)
          }
          res.writeHead(upstreamRes.statusCode || 502, respHeaders)

          // Passively capture OpenAI Responses API `resp_...` ID to link `previous_response_id` follow-ups
          if (routeMeta?.protocol === 'openai-responses' && routeMeta.sessionKey) {
            let captured = false
            let headBuf = ''
            upstreamRes.on('data', chunk => {
              res.write(chunk)
              if (captured) return
              headBuf += chunk.toString('utf8')
              const respId = extractResponseIdFromChunk(headBuf)
              if (respId) {
                captured = true
                pruneMapLru(responseIdToSession, MAX_RESPONSE_ID_LINKS)
                responseIdToSession.set(respId, routeMeta.sessionKey)
              } else if (headBuf.length > 4096) {
                // Stop scanning large payloads after response.created / initial envelope
                captured = true
              }
            })
            upstreamRes.on('end', () => res.end())
            upstreamRes.on('error', () => res.end())
          } else {
            upstreamRes.pipe(res)
          }
        },
      )

      upstreamReq.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: 'Upstream connection failed' }))
        } else {
          res.end()
        }
      })

      res.on('close', () => {
        if (!res.writableEnded) upstreamReq.destroy()
      })

      if (outboundBuf.length > 0) upstreamReq.write(outboundBuf)
      upstreamReq.end()
    })
  })

  return {
    server,
    stats,
    sessions,
    async warmupNeural() {
      const scorer = await resolveNeuralScorer()
      if (!scorer) return { active: false, reason: lastNeuralStatus.reason || 'unavailable' }
      const health = typeof scorer.health === 'function' ? await scorer.health() : { ok: true }
      lastNeuralStatus = {
        active: health?.ok === true,
        mode: neuralMode,
        reason: health?.ok === true ? null : 'neural_unhealthy',
      }
      return lastNeuralStatus
    },
    listen() {
      return new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen)
        server.listen(port, host, () => {
          const addr = server.address()
          resolveListen({
            host: addr.address,
            port: addr.port,
            url: `http://${addr.address}:${addr.port}`,
            routingMode,
            routeWhen,
            protocol,
            client: effectiveClient,
            profile: effectiveProfile ?? 'all',
            oneModelPerSession: true,
          })
        })
      })
    },
    async close() {
      await new Promise((resolveClose) => server.close(() => resolveClose()))
      if (sidecar) await sidecar.stop()
    },
  }
}
