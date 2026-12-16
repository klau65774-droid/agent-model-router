// Dual-channel Artificial Analysis live data client with local TTL cache,
// Stale-While-Revalidate (SWR), rate-limit protection, and offline degradation.
// Zero external dependencies (Node.js >= 18 native fetch).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const AA_OFFICIAL_BASE_URL = 'https://artificialanalysis.ai/api/v2'
export const AA_OFFICIAL_MODELS_PATH = '/language/models'
export const AA_OFFICIAL_FREE_PATH = '/language/models/free'
export const DEFAULT_CACHE_TTL_MS = 6 * 60 * 60 * 1000 // 6 hours -> ~4 syncs/day, well within 100 req/24h free tier
export const DEFAULT_MAX_PAGES = 10
export const DEFAULT_TIMEOUT_MS = 12000
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024 // 16 MB safety guard

export function defaultAACachePath() {
  return join(homedir(), '.agent-model-router', 'aa-live-cache.json')
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function toFiniteNumber(v, fallback = null) {
  if (v === null || v === undefined || v === '') return fallback
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function normalizeUrl(raw, label = 'URL') {
  if (typeof raw !== 'string' || !raw.trim()) throw new TypeError(`${label} must be a non-empty string`)
  let parsed
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new TypeError(`Invalid ${label}: ${raw}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`${label} must use http: or https:`)
  }
  return parsed
}

function parseRateLimitHeaders(headers) {
  if (!headers || typeof headers.get !== 'function') return null
  const limit = toFiniteNumber(headers.get('x-ratelimit-limit'))
  const remaining = toFiniteNumber(headers.get('x-ratelimit-remaining'))
  const reset = headers.get('x-ratelimit-reset') || null
  const retryAfter = toFiniteNumber(headers.get('retry-after'))
  if (limit === null && remaining === null && !reset && retryAfter === null) return null
  return { limit, remaining, reset, retryAfter }
}

/**
 * Normalize a raw AA v2 model record (or custom proxy record) into a canonical schema.
 * Supports both AA official v2 `/api/v2/language/models` shape and simplified custom JSON feeds.
 */
export function normalizeAAModel(raw) {
  if (!isPlainObject(raw)) return null
  const slug = String(raw.slug || raw.id || '').trim()
  const name = String(raw.name || slug).trim()
  if (!slug && !name) return null

  const evals = isPlainObject(raw.evaluations) ? raw.evaluations : {}
  const pricing = isPlainObject(raw.pricing) ? raw.pricing : {}
  const perf = isPlainObject(raw.performance_v3)
    ? raw.performance_v3
    : isPlainObject(raw.median_performance)
      ? raw.median_performance
      : isPlainObject(raw.performance)
        ? raw.performance
        : {}
  const creator = isPlainObject(raw.model_creator)
    ? String(raw.model_creator.name || raw.model_creator.slug || '').trim()
    : String(raw.creator || raw.provider || '').trim()

  const intelligenceIndex = toFiniteNumber(
    evals.artificial_analysis_intelligence_index ??
    evals.intelligence_index ??
    raw.intelligence_index ??
    raw.intelligenceIndex
  )
  const codingIndex = toFiniteNumber(
    evals.coding_index ??
    evals.artificial_analysis_coding_index ??
    raw.coding_index ??
    raw.codingIndex
  )
  const agenticIndex = toFiniteNumber(
    evals.agentic_index ??
    evals.artificial_analysis_agentic_index ??
    raw.agentic_index ??
    raw.agenticIndex
  )
  const mathIndex = toFiniteNumber(
    evals.math_index ??
    evals.artificial_analysis_math_index ??
    evals.aime ??
    raw.math_index ??
    raw.mathIndex
  )

  const capabilityIndexes = {}
  const capSource = isPlainObject(evals.capability_indexes) ? evals.capability_indexes : evals
  for (const [k, v] of Object.entries(capSource)) {
    const n = toFiniteNumber(v)
    if (n !== null && !['artificial_analysis_intelligence_index', 'coding_index', 'agentic_index', 'math_index'].includes(k)) {
      capabilityIndexes[k] = n
    }
  }

  const priceIn = toFiniteNumber(
    pricing.price_1m_input_tokens ?? raw.price_1m_input_tokens ?? raw.priceIn
  )
  const priceInCached = toFiniteNumber(
    pricing.price_1m_cached_input_tokens ??
    pricing.price_1m_input_cache_hit_tokens ??
    raw.price_1m_cached_input_tokens ??
    raw.priceInCached
  )
  const priceOut = toFiniteNumber(
    pricing.price_1m_output_tokens ?? raw.price_1m_output_tokens ?? raw.priceOut
  )
  const blendedPrice = toFiniteNumber(
    pricing.blended_price_1m_tokens ??
    pricing.price_1m_blended_3_to_1 ??
    raw.blended_price_1m_tokens ??
    raw.blendedPrice
  )
  const costToRun = toFiniteNumber(
    pricing.cost_to_run_intelligence_index ??
    pricing.cost_to_run ??
    raw.cost_to_run ??
    raw.costToRun
  )

  const hallucinationRate = toFiniteNumber(
    evals.hallucination_rate ??
    evals.aa_omniscience_hallucination_rate ??
    raw.hallucination_rate ??
    raw.hallucinationRate
  )
  const omniscienceIndex = toFiniteNumber(
    evals.aa_omniscience_index ??
    evals.omniscience_index ??
    raw.omniscience_index ??
    raw.omniscienceIndex
  )
  const reliabilityScore = toFiniteNumber(
    evals.reliability_index ??
    raw.reliability_index ??
    raw.reliabilityScore
  )
  const trustedAccess = typeof raw.trusted_access === 'boolean'
    ? raw.trusted_access
    : typeof raw.trustedAccess === 'boolean'
      ? raw.trustedAccess
      : false
  const parameters = raw.parameters ?? raw.parameter_count ?? null
  const licensing = typeof raw.licensing === 'string' ? raw.licensing : null

  const speedTps = toFiniteNumber(
    perf.mean_output_tokens_per_second ??
    perf.median_output_tokens_per_second ??
    raw.median_output_tokens_per_second ??
    raw.speedTps
  )
  const ttftSeconds = toFiniteNumber(
    perf.mean_time_to_first_token_seconds ??
    perf.median_time_to_first_token_seconds ??
    raw.median_time_to_first_token_seconds ??
    raw.ttftSeconds
  )
  const timePerTaskSeconds = toFiniteNumber(
    perf.time_per_task_seconds ??
    perf.mean_time_per_task_seconds ??
    raw.time_per_task_seconds ??
    raw.timePerTaskSeconds
  )

  const contextWindow = toFiniteNumber(raw.context_window ?? raw.contextWindow)
  const contextK = contextWindow !== null
    ? (contextWindow >= 1024 ? Math.round(contextWindow / 1000) : Math.round(contextWindow))
    : toFiniteNumber(raw.contextK)

  const effortDetected = detectEffortVariant(name, slug, raw.reasoning_effort ?? raw.effort)
  const openWeights = typeof raw.open_weights === 'boolean'
    ? raw.open_weights
    : typeof raw.openWeights === 'boolean'
      ? raw.openWeights
      : (typeof raw.licensing === 'string' && /open|apache|mit|llama|bsd/i.test(raw.licensing))
        ? true
        : null

  const modalities = normalizeModalities(raw.modalities)

  return {
    id: String(raw.id || slug),
    slug: slug || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
    name,
    creator: creator || 'unknown',
    releaseDate: raw.release_date ?? raw.releaseDate ?? null,
    effortVariant: effortDetected,
    evaluations: {
      intelligenceIndex,
      codingIndex,
      agenticIndex,
      mathIndex,
      capabilityIndexes,
    },
    pricing: {
      priceIn,
      priceInCached,
      priceOut,
      blendedPrice,
      costToRun,
    },
    performance: {
      speedTps,
      ttftSeconds,
      timePerTaskSeconds,
    },
    safety: {
      hallucinationRate,
      omniscienceIndex,
      reliabilityScore,
      trustedAccess,
    },
    contextK,
    parameters,
    licensing,
    openWeights,
    modalities,
    rawTier: raw.tier ?? null,
  }
}

export function detectEffortVariant(name = '', slug = '', explicit = null) {
  if (explicit && ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'adaptive', 'none'].includes(String(explicit).toLowerCase())) {
    const e = String(explicit).toLowerCase()
    if (e === 'minimal' || e === 'none') return 'low'
    if (e === 'adaptive') return 'high'
    return e
  }
  const s = `${name} ${slug}`.toLowerCase()
  if (/\b(?:xhigh|extra[\s-]*high)\b|\(xhigh\)/.test(s)) return 'xhigh'
  if (/\b(?:max|maximum)\b|\(max\)/.test(s)) return 'max'
  if (/\b(?:high)\b|\(high\)/.test(s)) return 'high'
  if (/\b(?:medium|med|mid)\b|\(medium\)/.test(s)) return 'medium'
  if (/\b(?:low|minimal|min|non-reasoning|no[\s-]*reasoning)\b|\(low\)|\(minimal\)/.test(s)) return 'low'
  if (/\b(?:adaptive|reasoning|thinking)\b|\(adaptive\)/.test(s)) return 'high'
  return null
}

function normalizeModalities(m) {
  if (!m) return null
  if (Array.isArray(m)) {
    const lowered = m.map(x => String(x).toLowerCase())
    return {
      image: lowered.some(x => x.includes('image') || x.includes('vision')),
      video: lowered.some(x => x.includes('video')),
      audio: lowered.some(x => x.includes('audio') || x.includes('speech')),
    }
  }
  if (isPlainObject(m)) {
    return {
      image: Boolean(m.image || m.vision),
      video: Boolean(m.video),
      audio: Boolean(m.audio),
    }
  }
  return null
}

async function fetchJsonWithGuard(url, { headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Global fetch is unavailable; Node.js >= 18 is required')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'agent-model-router/aa-client-v1',
        ...headers,
      },
      signal: controller.signal,
    })
    const rateLimit = parseRateLimitHeaders(res.headers)
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
      throw new Error(`Response exceeded ${MAX_RESPONSE_BYTES} byte safety limit`)
    }
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} from ${new URL(url).host}`)
      err.status = res.status
      err.rateLimit = rateLimit
      throw err
    }
    let json
    try {
      json = JSON.parse(text)
    } catch {
      throw new Error(`Invalid JSON payload from ${new URL(url).host}`)
    }
    return { json, rateLimit, status: res.status }
  } finally {
    clearTimeout(timer)
  }
}

function extractRecordsFromEnvelope(payload) {
  if (Array.isArray(payload)) {
    return { records: payload, pagination: null, meta: {} }
  }
  if (!isPlainObject(payload)) {
    throw new Error('Unexpected payload root; expected JSON object or array')
  }
  const records = Array.isArray(payload.data)
    ? payload.data
    : Array.isArray(payload.models)
      ? payload.models
      : Array.isArray(payload.items)
        ? payload.items
        : null
  if (!records) {
    throw new Error('JSON payload missing data/models array')
  }
  const pagination = isPlainObject(payload.pagination) ? payload.pagination : null
  const meta = {
    tier: payload.tier ?? null,
    intelligenceIndexVersion: payload.intelligence_index_version ?? payload.intelligenceIndexVersion ?? null,
  }
  return { records, pagination, meta }
}

/**
 * Fetch all pages from the official Artificial Analysis Data API v2.
 */
export async function fetchFromOfficialAA({
  apiKey = process.env.AA_API_KEY,
  baseUrl = process.env.AA_API_BASE_URL || AA_OFFICIAL_BASE_URL,
  endpointPath = AA_OFFICIAL_MODELS_PATH,
  maxPages = DEFAULT_MAX_PAGES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiKey || !String(apiKey).trim()) {
    throw new Error('AA_API_KEY is required for official Artificial Analysis API v2')
  }
  const parsedBase = normalizeUrl(baseUrl, 'official AA baseUrl')
  const baseTrimmed = parsedBase.toString().replace(/\/+$/, '')
  const normalizedPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`

  const collected = []
  let page = 1
  let lastMeta = {}
  let lastRateLimit = null
  let pagesFetched = 0

  while (page <= maxPages) {
    const u = new URL(`${baseTrimmed}${normalizedPath}`)
    if (page > 1) u.searchParams.set('page', String(page))
    const { json, rateLimit } = await fetchJsonWithGuard(u.toString(), {
      headers: { 'x-api-key': String(apiKey).trim() },
      timeoutMs,
      fetchImpl,
    })
    pagesFetched += 1
    if (rateLimit) lastRateLimit = rateLimit
    const { records, pagination, meta } = extractRecordsFromEnvelope(json)
    lastMeta = { ...lastMeta, ...meta }
    for (const r of records) {
      const normalized = normalizeAAModel(r)
      if (normalized) collected.push(normalized)
    }
    const hasMore = Boolean(pagination?.has_more) &&
      (pagination.total_pages ? page < Number(pagination.total_pages) : records.length > 0)
    if (!hasMore) break
    if (lastRateLimit && lastRateLimit.remaining !== null && lastRateLimit.remaining <= 1) {
      break // conserve last request in 24h window
    }
    page += 1
  }

  return {
    channel: 'official-v2',
    sourceHost: parsedBase.host,
    fetchedAt: new Date().toISOString(),
    pagesFetched,
    rateLimit: lastRateLimit,
    meta: lastMeta,
    models: deduplicateModels(collected),
  }
}

/**
 * Fetch model records from a custom JSON / proxy URL (Channel 2).
 */
export async function fetchFromCustomUrl({
  customUrl = process.env.AA_CUSTOM_URL,
  authHeader = process.env.AA_CUSTOM_AUTH,
  apiKey = process.env.AA_CUSTOM_API_KEY,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!customUrl || !String(customUrl).trim()) {
    throw new Error('customUrl (or AA_CUSTOM_URL) is required for custom JSON channel')
  }
  const parsed = normalizeUrl(customUrl, 'custom AA URL')
  const headers = {}
  if (authHeader && String(authHeader).trim()) headers.Authorization = String(authHeader).trim()
  if (apiKey && String(apiKey).trim()) headers['x-api-key'] = String(apiKey).trim()

  const { json, rateLimit } = await fetchJsonWithGuard(parsed.toString(), {
    headers,
    timeoutMs,
    fetchImpl,
  })
  const { records, meta } = extractRecordsFromEnvelope(json)
  const models = records.map(normalizeAAModel).filter(Boolean)

  return {
    channel: 'custom-url',
    sourceHost: parsed.host,
    fetchedAt: new Date().toISOString(),
    pagesFetched: 1,
    rateLimit,
    meta,
    models: deduplicateModels(models),
  }
}

function deduplicateModels(models) {
  const seen = new Map()
  for (const m of models) {
    const key = `${m.slug}::${m.effortVariant || 'default'}`
    if (!seen.has(key)) seen.set(key, m)
  }
  return [...seen.values()]
}

export function readAACache(cachePath = defaultAACachePath()) {
  try {
    if (!cachePath || !existsSync(cachePath)) return null
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'))
    if (!isPlainObject(parsed) || !Array.isArray(parsed.models)) return null
    return parsed
  } catch {
    return null
  }
}

export function writeAACache(snapshot, cachePath = defaultAACachePath()) {
  if (!cachePath) return false
  try {
    mkdirSync(dirname(cachePath), { recursive: true })
    const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf8')
    renameSync(tmp, cachePath)
    return true
  } catch {
    return false
  }
}

/**
 * Dual-channel live AA store with TTL cache, SWR, and graceful fallback.
 */
export class AADualChannelClient {
  constructor({
    apiKey = process.env.AA_API_KEY || null,
    baseUrl = process.env.AA_API_BASE_URL || AA_OFFICIAL_BASE_URL,
    endpointPath = AA_OFFICIAL_MODELS_PATH,
    customUrl = process.env.AA_CUSTOM_URL || null,
    customAuth = process.env.AA_CUSTOM_AUTH || null,
    customApiKey = process.env.AA_CUSTOM_API_KEY || null,
    preferChannel = 'auto', // 'auto' | 'official' | 'custom'
    cachePath = defaultAACachePath(),
    ttlMs = DEFAULT_CACHE_TTL_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxPages = DEFAULT_MAX_PAGES,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.apiKey = apiKey
    this.baseUrl = baseUrl
    this.endpointPath = endpointPath
    this.customUrl = customUrl
    this.customAuth = customAuth
    this.customApiKey = customApiKey
    this.preferChannel = preferChannel
    this.cachePath = cachePath
    this.ttlMs = ttlMs
    this.timeoutMs = timeoutMs
    this.maxPages = maxPages
    this.fetchImpl = fetchImpl
    this._memory = readAACache(cachePath)
    this._inflight = null
    this._lastError = null
  }

  configuredChannels() {
    const list = []
    if (this.customUrl) list.push('custom-url')
    if (this.apiKey) list.push('official-v2')
    return list
  }

  _channelOrder(overrideChannel = null) {
    const mode = overrideChannel || this.preferChannel
    if (mode === 'official' || mode === 'official-v2') {
      return [this.apiKey ? 'official-v2' : null, this.customUrl ? 'custom-url' : null].filter(Boolean)
    }
    if (mode === 'custom' || mode === 'custom-url') {
      return [this.customUrl ? 'custom-url' : null, this.apiKey ? 'official-v2' : null].filter(Boolean)
    }
    // auto: if customUrl is explicitly provided, try customUrl first (often a local/team mirror that saves AA quota), then official-v2
    return [this.customUrl ? 'custom-url' : null, this.apiKey ? 'official-v2' : null].filter(Boolean)
  }

  cacheStatus(now = Date.now()) {
    const snap = this._memory ?? readAACache(this.cachePath)
    if (!snap || !snap.fetchedAt) {
      return {
        hasCache: false,
        fresh: false,
        ageMs: null,
        channel: null,
        modelCount: 0,
        fetchedAt: null,
        rateLimit: null,
        lastError: this._lastError,
        configuredChannels: this.configuredChannels(),
      }
    }
    const fetchedMs = Date.parse(snap.fetchedAt)
    const ageMs = Number.isFinite(fetchedMs) ? Math.max(0, now - fetchedMs) : Infinity
    return {
      hasCache: true,
      fresh: ageMs <= this.ttlMs,
      ageMs,
      channel: snap.channel ?? null,
      sourceHost: snap.sourceHost ?? null,
      modelCount: Array.isArray(snap.models) ? snap.models.length : 0,
      fetchedAt: snap.fetchedAt,
      rateLimit: snap.rateLimit ?? null,
      meta: snap.meta ?? {},
      lastError: this._lastError,
      configuredChannels: this.configuredChannels(),
    }
  }

  async sync({ channel = null, customUrl = null, apiKey = null } = {}) {
    if (this._inflight && !customUrl && !apiKey && !channel) return this._inflight

    const run = async () => {
      const effCustomUrl = customUrl ?? this.customUrl
      const effApiKey = apiKey ?? this.apiKey
      const order = []
      const mode = channel || this.preferChannel
      if (mode === 'official' || mode === 'official-v2') {
        if (effApiKey) order.push('official-v2')
        if (effCustomUrl && !channel) order.push('custom-url')
      } else if (mode === 'custom' || mode === 'custom-url') {
        if (effCustomUrl) order.push('custom-url')
        if (effApiKey && !channel) order.push('official-v2')
      } else {
        if (effCustomUrl) order.push('custom-url')
        if (effApiKey) order.push('official-v2')
      }

      if (!order.length) {
        const err = 'No live AA channel configured (set AA_API_KEY or AA_CUSTOM_URL)'
        this._lastError = err
        return {
          ok: false,
          source: this._memory ? 'stale-cache' : 'offline-fallback',
          error: err,
          snapshot: this._memory,
          attempts: [],
        }
      }

      const attempts = []
      for (const ch of order) {
        try {
          const snap = ch === 'official-v2'
            ? await fetchFromOfficialAA({
                apiKey: effApiKey,
                baseUrl: this.baseUrl,
                endpointPath: this.endpointPath,
                maxPages: this.maxPages,
                timeoutMs: this.timeoutMs,
                fetchImpl: this.fetchImpl,
              })
            : await fetchFromCustomUrl({
                customUrl: effCustomUrl,
                authHeader: this.customAuth,
                apiKey: this.customApiKey,
                timeoutMs: this.timeoutMs,
                fetchImpl: this.fetchImpl,
              })
          this._memory = snap
          this._lastError = null
          writeAACache(snap, this.cachePath)
          attempts.push({ channel: ch, ok: true, count: snap.models.length })
          return {
            ok: true,
            source: ch,
            error: null,
            snapshot: snap,
            attempts,
          }
        } catch (err) {
          attempts.push({
            channel: ch,
            ok: false,
            error: err.message,
            status: err.status ?? null,
          })
          this._lastError = `${ch}: ${err.message}`
        }
      }

      return {
        ok: false,
        source: this._memory ? 'stale-cache' : 'offline-fallback',
        error: this._lastError,
        snapshot: this._memory,
        attempts,
      }
    }

    const promise = run()
    if (!customUrl && !apiKey && !channel) {
      this._inflight = promise
      promise.finally(() => {
        if (this._inflight === promise) this._inflight = null
      })
    }
    return promise
  }

  /**
   * Retrieve the best available AA snapshot using TTL + Stale-While-Revalidate.
   * Never throws; degrades cleanly to cached or empty snapshot for local catalog fallback.
   */
  async getSnapshot({ forceRefresh = false, allowStaleWhileRevalidate = true } = {}) {
    if (forceRefresh) {
      return this.sync()
    }
    const status = this.cacheStatus()
    if (status.hasCache && status.fresh) {
      return {
        ok: true,
        source: 'cache-fresh',
        error: null,
        snapshot: this._memory,
        attempts: [],
      }
    }
    if (status.hasCache && allowStaleWhileRevalidate && this.configuredChannels().length > 0) {
      // Trigger background refresh without blocking current request
      void this.sync().catch(() => {})
      return {
        ok: true,
        source: 'cache-swr',
        error: null,
        snapshot: this._memory,
        attempts: [],
      }
    }
    if (this.configuredChannels().length > 0) {
      return this.sync()
    }
    return {
      ok: Boolean(status.hasCache),
      source: status.hasCache ? 'cache-stale-offline' : 'offline-fallback',
      error: null,
      snapshot: this._memory,
      attempts: [],
    }
  }
}
