// Zero-dependency client model whitelist matching, alias normalization, and session model locking.
// Ensures routing strictly selects from the host client's available model list and pins the choice
// for the session to protect prompt prefix caching. A conflict requires a fresh session.

import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { modelIdentifier } from './metadata.mjs'
export { modelIdentifier }

const PROVIDER_PREFIX_RE = /^(?:anthropic|openai|google|gemini|openrouter|azure|bedrock|vertex|deepseek|qwen|dashscope|moonshot|kimi|xai|zhipu|zai|minimax|doubao|volcengine|ark|bytedance)\//i
const DATE_SUFFIX_RE = /(?:[-@](?:20\d{2}[-_]?\d{2}[-_]?\d{2}|latest))$/i

export function sessionKey(id) {
  return createHash('sha256').update(String(id)).digest('hex').slice(0, 32)
}

// Detect an alias being rebound without storing a second set of provider details.
export function endpointKey({ id, model, apiModel, apiProtocol, provider }) {
  return sessionKey(JSON.stringify([id ?? model, apiModel ?? id ?? model, apiProtocol ?? null, provider ?? null]))
}

export function normalizeModelKey(id) {
  if (typeof id !== 'string') return ''
  let s = id.trim().toLowerCase()
  s = s.replace(PROVIDER_PREFIX_RE, '')
  s = s.replace(DATE_SUFFIX_RE, '')
  s = s.replace(/[._\s]+/g, '-')
  return s
}

function inferFallbackModel(clientModelId) {
  const raw = String(clientModelId).trim()
  const lower = raw.toLowerCase()

  let provider = 'custom'
  let apiProtocol = 'openai-chat-effort'
  if (lower.includes('claude')) { provider = 'anthropic'; apiProtocol = 'anthropic-messages-adaptive' }
  else if (lower.includes('gpt') || /\bo[1-9]\b/.test(lower) || lower.includes('codex')) { provider = 'openai'; apiProtocol = 'openai-responses' }
  else if (lower.includes('gemini')) { provider = 'gemini'; apiProtocol = 'gemini-interactions' }
  else if (lower.includes('kimi')) { provider = 'kimi'; apiProtocol = 'kimi-chat' }
  else if (lower.includes('deepseek')) { provider = 'deepseek'; apiProtocol = 'deepseek-chat' }
  else if (lower.includes('qwen')) { provider = 'qwen'; apiProtocol = 'qwen-dashscope-effort' }
  else if (lower.includes('glm')) { provider = 'glm'; apiProtocol = 'zai-glm-effort' }
  else if (lower.includes('minimax')) { provider = 'minimax'; apiProtocol = 'openai-chat-effort' }
  else if (lower.includes('doubao') || lower.includes('seed')) { provider = 'doubao'; apiProtocol = 'ark-chat-effort' }
  else if (lower.includes('grok')) { provider = 'xai'; apiProtocol = 'xai-responses-xhigh' }

  const isLite = /(?:^|[^a-z0-9])(?:mini|flash|haiku|lite|nano|small|fast|air|turbo)(?:$|[^a-z0-9])/i.test(lower)
  const isFlagship = !isLite && /(?:^|[^a-z0-9])(?:opus|max|ultra|flagship|k3|reasoner|r1|astra|sol|fable|gpt-[56]\.[2-9]|gemini-[2-9](?:\.\d+)?-pro)(?:$|[^a-z0-9])/i.test(lower)
  const tier = isLite ? 'lite' : isFlagship ? 'flagship' : 'pro'
  const baseCap = tier === 'flagship' ? 9.6 : tier === 'pro' ? 8.9 : 7.8
  const codingBoost = /(?:codex|code|coder)/i.test(lower) ? 0.5 : 0
  const hasVision = /(?:claude|gpt-4o|gpt-5|gemini|kimi|qwen-vl|glm-4v|grok|omni|vision)/i.test(lower)

  return {
    id: raw,
    apiModel: raw,
    clientModelId: raw,
    catalogMatch: 'fallback',
    name: raw,
    provider,
    region: null,
    apiProtocol,
    tier,
    deprecated: false,
    caps: {
      reasoning: Math.min(9.8, baseCap),
      coding: Math.min(9.8, baseCap + codingBoost),
      chinese: ['kimi', 'deepseek', 'qwen', 'glm', 'minimax', 'doubao'].includes(provider) ? 9.0 : 8.2,
      writing: Math.min(9.5, baseCap - 0.1),
      agentic: Math.min(9.8, baseCap + codingBoost * 0.5),
    },
    modalities: { text: true, image: hasVision, audio: provider === 'gemini', video: provider === 'gemini' },
    tools: ['web', 'code', 'fs', 'mcp'],
    contextK: provider === 'gemini' ? 1000 : 200,
    priceIn: tier === 'flagship' ? 5.0 : tier === 'pro' ? 2.0 : 0.4,
    priceInCached: null,
    priceOut: tier === 'flagship' ? 20.0 : tier === 'pro' ? 8.0 : 1.6,
    speedTps: tier === 'lite' ? 120 : tier === 'pro' ? 75 : 50,
    thinking: 'effort',
    note: '来自客户端白名单的未收录模型（按模型族系推断基础能力）',
  }
}

/**
 * Filter and map a client-supplied list of available model IDs against the catalog.
 * Preserves the client's exact model ID on `clientModelId` and never silently drops unknown client models.
 */
export function filterModelsByWhitelist(catalogModels, availableModels) {
  if (!Array.isArray(availableModels) || availableModels.length === 0) {
    throw new TypeError('availableModels must be a non-empty array of model IDs')
  }
  const seen = new Set()
  const requested = []
  for (const raw of availableModels) {
    if (typeof raw !== 'string' || !modelIdentifier(raw.trim())) {
      throw new TypeError('availableModels entries must be non-empty strings')
    }
    const trimmed = raw.trim()
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      requested.push(trimmed)
    }
  }

  const exactIndex = new Map()
  const normIndex = new Map()
  for (const m of catalogModels) {
    exactIndex.set(m.id.toLowerCase(), m)
    if (m.apiModel) exactIndex.set(m.apiModel.toLowerCase(), m)
    const nk = normalizeModelKey(m.id)
    if (nk && !normIndex.has(nk)) normIndex.set(nk, m)
    if (m.apiModel) {
      const nak = normalizeModelKey(m.apiModel)
      if (nak && !normIndex.has(nak)) normIndex.set(nak, m)
    }
  }
  // Restore explicit host aliases too. A canonical ID or API ID always wins a collision.
  for (const m of catalogModels) {
    if (!modelIdentifier(m.clientModelId)) continue
    const key = m.clientModelId.toLowerCase()
    if (!exactIndex.has(key)) exactIndex.set(key, m)
  }

  const matched = []
  let exactCount = 0
  let aliasCount = 0
  let fallbackCount = 0

  for (const clientModelId of requested) {
    const lower = clientModelId.toLowerCase()
    const exact = exactIndex.get(lower)
    if (exact) {
      exactCount++
      matched.push({ ...exact, clientModelId, catalogMatch: 'exact' })
      continue
    }
    const norm = normalizeModelKey(clientModelId)
    const alias = normIndex.get(norm)
    if (alias) {
      aliasCount++
      matched.push({ ...alias, clientModelId, catalogMatch: 'alias' })
      continue
    }
    fallbackCount++
    matched.push(inferFallbackModel(clientModelId))
  }

  return {
    models: matched,
    summary: {
      enforced: true,
      requested,
      totalCount: matched.length,
      exactCount,
      aliasCount,
      fallbackCount,
    },
  }
}

export function defaultSessionLockPath() {
  return process.env.AMR_SESSION_LOCK_FILE || join(homedir(), '.agent-model-router', 'session-locks.json')
}

function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(tmp, filePath)
  } finally { try { unlinkSync(tmp) } catch {} }
}

// Only operational identifiers, never labels, free text or executable parameters from disk.
function storedPin(sessionId, pin) {
  const { model, clientModelId, apiModel, apiProtocol, provider, tier, effort, availableModels, lockedAt, source } = pin
  if (!modelIdentifier(model) || !modelIdentifier(clientModelId) ||
      [apiModel, apiProtocol, provider].some(value => value != null && !modelIdentifier(value)) ||
      (pin.endpointHash != null && (typeof pin.endpointHash !== 'string' || !/^[a-f0-9]{32}$/.test(pin.endpointHash))) ||
      !['lite', 'pro', 'flagship'].includes(tier) || !['low', 'medium', 'high', 'max'].includes(effort) ||
      (availableModels != null && (!Array.isArray(availableModels) || !availableModels.length || !availableModels.every(modelIdentifier)))) {
    throw new TypeError('Invalid lock data')
  }
  const endpointHash = pin.endpointHash ?? (apiModel != null ? endpointKey(pin) : undefined)
  return { sessionId, model, clientModelId, endpointHash, tier, effort, availableModels, lockedAt: new Date(lockedAt).toISOString(),
    source: source === 'manual_pin' ? source : 'route' }
}

/**
 * Stores pinned model selections per sessionId (in-memory for MCP, optional JSON file for CLI).
 */
export class SessionLockStore {
  constructor(filePath = null) {
    this.filePath = filePath
    this.locks = new Map()
    this.degraded = false
    if (filePath && existsSync(filePath)) {
      try {
        const st = lstatSync(filePath)
        if (!st.isFile() || st.nlink !== 1 || st.size > 1048576) throw new Error()
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            const key = /^[a-f0-9]{32}$/.test(k) && k === v.sessionId ? k : sessionKey(k)
            this.locks.set(key, storedPin(key, v))
          }
        } else throw new Error()
      } catch {
        this.degraded = true
      }
    }
  }

  _persist(key, entry) {
    if (!this.filePath || this.degraded) return
    const lockPath = this.filePath + '.lock'
    let fd
    try {
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 })
      fd = openSync(lockPath, 'wx', 0o600)
      const latest = new SessionLockStore(this.filePath)
      if (latest.degraded) throw new Error('Unavailable lock file')
      if (entry && latest.locks.has(key)) {
        this.locks = latest.locks
        return
      }
      if (entry) latest.locks.set(key, entry)
      else latest.locks.delete(key)
      this.locks = latest.locks
      const obj = Object.create(null)
      for (const [k, v] of this.locks.entries()) obj[k] = storedPin(k, v)
      atomicWriteJson(this.filePath, obj)
    } catch { this.degraded = true } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch {}
        try { unlinkSync(lockPath) } catch {}
      }
    }
  }

  get(sessionId) {
    return this.locks.get(sessionKey(sessionId)) ?? null
  }

  pin(sessionId, record) {
    if (this.get(sessionId)) throw new TypeError('Session already pinned. Start a fresh session.')
    const entry = {
      sessionId: sessionKey(sessionId),
      endpointHash: endpointKey(record),
      model: record.model,
      clientModelId: record.clientModelId ?? record.apiModel ?? record.model,
      apiModel: record.apiModel ?? record.model,
      apiProtocol: record.apiProtocol ?? null,
      modelName: record.modelName ?? record.model,
      provider: record.provider ?? null,
      tier: record.tier ?? 'pro',
      effort: record.effort ?? 'high',
      apiParams: record.apiParams ?? {},
      catalogMatch: record.catalogMatch ?? 'exact',
      availableModels: Array.isArray(record.availableModels) ? [...record.availableModels] : null,
      lockedAt: record.lockedAt ?? new Date().toISOString(),
      source: record.source ?? 'route',
    }
    this.locks.set(entry.sessionId, entry)
    this._persist(entry.sessionId, entry)
    return this.locks.get(entry.sessionId)
  }

  unlock(sessionId) {
    const existed = this.locks.delete(sessionKey(sessionId))
    if (existed) this._persist(sessionKey(sessionId), null)
    return existed
  }

  list() {
    return [...this.locks.values()]
  }
}
