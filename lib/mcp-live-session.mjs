// Session opt-in is independent of model pins. The stdio server serializes calls.
import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { AADualChannelClient } from './aa-client.mjs'
import { CORE_DIMENSIONS, mergeLiveAndLocalCatalog } from './aa-merger.mjs'
import { isObject } from './context.mjs'
import { recommendJoint } from './joint-recommender.mjs'
import { modelIdentifier, publicLabel } from './metadata.mjs'
import { createNeuralScorerClient } from './neural-scorer-client.mjs'
import {
  buildPlatformDispatch,
  expandEffortVariantsForLockedModel,
  scopeCandidatesToPlatform,
} from './platform-pool.mjs'
import { sessionKey } from './session-lock.mjs'

const channels = ['auto', 'official-v2', 'custom-url']
const neuralTasks = ['code', 'math', 'reasoning', 'chinese', 'writing', 'extract', 'knowledge', 'multimodal']
const neuralEfforts = ['low', 'medium', 'high', 'max']
const sessionId = { type: 'string', minLength: 1, default: 'default' }
const string = { type: 'string', minLength: 1 }
const boolean = { type: 'boolean' }
const weight = { type: 'number', minimum: 0, maximum: 1 }
const slider = { type: 'number', minimum: 0, maximum: 5 }
const region = { type: 'string', enum: ['us', 'cn'] }
const object = properties => ({ type: 'object', properties, additionalProperties: false })

export const LIVE_SCHEMAS = {
  live_recommender_session: object({
    action: { type: 'string', enum: ['status', 'enable', 'disable'], default: 'status' },
    sessionId,
    confirmUserRequest: { ...boolean, description: '仅在用户明确要求本会话开启时设为 true，开启时必填' },
    aaChannel: { type: 'string', enum: [...channels, 'offline'], default: 'auto' },
    aaUrl: { ...string, description: 'HTTP(S) 自定义 JSON 数据源或代理地址' },
    neuralMode: { type: 'string', enum: ['auto', 'local-onnx', 'external', 'off'], default: 'auto' },
    neuralUrl: { ...string, description: '仅限 HTTP(S) 本机回环地址' },
    neuralWeight: { ...weight, default: 0.65 },
    warmupNeural: { ...boolean, default: false },
    lockModelPerSession: { ...boolean, default: false, description: '开启后首轮选定模型并锁死，同一会话后续补充提示词仅动态调整该模型的思考强度' },
  }),
  recommend_models_live: {
    ...object({
      prompt: string, sessionId,
      preferences: object({
        preset: { type: 'string', enum: ['quality', 'balanced', 'budget', 'speed', 'safety'] },
        specs: slider, intelligence: slider, performance: slider, economics: slider, safety: slider,
        safetyFloor: weight, needVision: boolean, needVideo: boolean, region,
        providers: { type: 'array', items: string }, openWeightsOnly: boolean,
        minContextK: { type: 'number', minimum: 0 }, maxPriceOut: { type: 'number', minimum: 0 },
      }),
      availableModels: { type: 'array', minItems: 1, items: string, description: '客户端可用模型严格白名单' },
      scope: { type: 'string', enum: ['platform', 'global'], default: 'platform', description: '候选范围：platform（自动收敛至当前平台可用模型）或 global（全量榜单）' },
      lockModel: { ...boolean, description: '启用单模型会话锁：首轮定模并锁死，后续仅调整该模型思考强度' },
      topK: { type: 'integer', minimum: 1, maximum: 20, default: 5 },
      maxPerFamily: { type: 'integer', minimum: 1, maximum: 5, default: 1 },
      refresh: { ...boolean, default: false }, useNeural: { ...boolean, default: true }, neuralWeight: weight,
    }),
    required: ['prompt'],
  },
  sync_aa_models: object({
    action: { type: 'string', enum: ['list', 'sync'], default: 'list' },
    sessionId, channel: { type: 'string', enum: channels }, provider: string, region,
    scope: { type: 'string', enum: ['platform', 'global'], default: 'platform' },
    liveOnly: { ...boolean, default: false },
    limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
  }),
}

// Validate the same closed set of fields advertised to MCP. Never reflect unknown keys.
function validate(value, schema, field = 'arguments') {
  switch (schema.type) {
    case 'object':
      if (!isObject(value) || schema.required?.some(key => !Object.hasOwn(value, key))) break
      for (const [key, item] of Object.entries(value)) {
        if (!Object.hasOwn(schema.properties, key)) throw new TypeError('Unsupported live recommender argument')
        validate(item, schema.properties[key], key)
      }
      return
    case 'array':
      if (!Array.isArray(value) || value.length < (schema.minItems ?? 0)) break
      for (const item of value) validate(item, schema.items, field)
      return
    case 'string':
      if (typeof value === 'string' && value.trim() && (!schema.enum || schema.enum.includes(value))) return
      break
    case 'boolean':
      if (typeof value === 'boolean') return
      break
    case 'number':
    case 'integer':
      if (Number.isFinite(value) && (schema.type !== 'integer' || Number.isInteger(value)) &&
          value >= schema.minimum && value <= (schema.maximum ?? Infinity)) return
  }
  throw new TypeError('Invalid ' + field)
}

function endpoint(raw, neural = false) {
  let url
  try { url = new URL(raw) } catch { /* never return URL parser diagnostics */ }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      !/^https?:\/\/[^/\\]/i.test(raw.trim()) || /[\\\s]/.test(raw.trim())) {
    throw new TypeError(neural ? 'Invalid neuralUrl' : 'Invalid aaUrl')
  }
  if (neural && (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(raw.trim()) ||
      url.search || url.hash)) throw new TypeError('neuralUrl must be an HTTP(S) loopback base URL')
  return url
}

function publicHost(host) {
  if (typeof host !== 'string') return null
  if (/^\[[\da-f:]+\](?::\d+)?$/i.test(host)) return host
  return /^[\w.-]+(?::\d+)?$/.test(host) ? publicLabel(host) : null
}

// A redirect could otherwise carry a prompt or an AA credential to a different host.
const directFetch = (url, options) => fetch(url, { ...options, redirect: 'error' })
const scorerAt = baseUrl => createNeuralScorerClient({ baseUrl, fetchImpl: directFetch })
const neuralDir = fileURLToPath(new URL('../neural/', import.meta.url))
const artifacts = ['router_5dim_cross_attn.onnx', 'encoder_e5_small_int8.onnx', 'tokenizer.json']

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(error => error ? reject(error) : resolve(port))
    })
  })
}

export class LocalSidecar {
  kill() {
    this.child?.kill('SIGKILL')
  }

  stop() {
    this._restartRequested = false
    // A concurrent warmup may still be reserving its port or polling /health.
    this._stopping ??= Promise.all([this._starting, this._terminate()]).finally(() => {
      this._stopping = null
    })
    return this._stopping
  }

  async _terminate() {
    const child = this.child
    if (!child) return
    this.scorer = null
    const timer = setTimeout(() => child.kill('SIGKILL'), 500).unref()
    child.kill()
    await this.closed
    clearTimeout(timer)
  }

  start() {
    if (this._stopping) {
      // A later disable can withdraw a warmup queued during shutdown.
      this._restartRequested = true
      return this._stopping.then(() => this._restartRequested ? this.start() : { reason: 'neural_stopped' })
    }
    if (this.scorer) return Promise.resolve({ scorer: this.scorer })
    this._starting ??= this._launch().finally(() => { this._starting = null })
    return this._starting
  }

  async _launch() {
    try {
      const dir = process.env.AMR_NEURAL_ARTIFACTS_DIR || join(neuralDir, 'artifacts')
      if (!artifacts.every(file => statSync(join(dir, file), { throwIfNoEntry: false })?.isFile())) {
        return { reason: 'artifacts_missing' }
      }
      const port = await freePort()
      if (this._stopping) return { reason: 'neural_stopped' }
      const scorer = scorerAt('http://127.0.0.1:' + port)
      // Local inference has no use for the AA client's credentials or proxy URL.
      const env = Object.fromEntries(Object.keys(process.env).filter(k => !/^AA_/i.test(k)).map(k => [k, process.env[k]]))
      const child = spawn(process.env.AMR_PYTHON_BIN || 'python', [
        '-B', join(neuralDir, 'infer_server.py'), '--host', '127.0.0.1', '--port', String(port), '--artifacts-dir', dir,
      ], { env, shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
      this.child = child
      child.on('error', () => {}) // close follows spawn errors, including ENOENT
      child.stderr?.resume()
      this.closed = new Promise(resolve => child.once('close', () => {
        this.child = null
        this.scorer = null
        resolve()
      }))
      const deadline = Date.now() + 15000
      while (this.child && !this._stopping && Date.now() < deadline) {
        const health = await scorer.health()
        if (this._stopping) return { reason: 'neural_stopped' }
        if (health.ok === true && this.child) {
          this.scorer = scorer
          return { scorer }
        }
        await delay(100)
      }
      if (this._stopping) return { reason: 'neural_stopped' }
      if (!this.child) return { reason: 'neural_start_failed' }
      await this._terminate()
      return { reason: 'neural_start_timeout' }
    } catch {
      await this._terminate()
      return { reason: 'neural_start_failed' }
    }
  }
}

function createSession(a, aaUrl, neuralUrl) {
  const aaChannel = a.aaChannel ?? 'auto'
  const neuralMode = a.neuralMode ?? 'auto'
  if (!neuralUrl && process.env.AMR_NEURAL_URL) neuralUrl = endpoint(process.env.AMR_NEURAL_URL, true)
  if (neuralMode === 'external' && !neuralUrl) {
    throw new TypeError('neuralUrl or AMR_NEURAL_URL is required when neuralMode is external')
  }
  const external = neuralUrl && ['auto', 'external'].includes(neuralMode) ? scorerAt(neuralUrl.href) : null
  return {
    aaChannel, aaUrl, neuralMode, external, neuralWeight: a.neuralWeight ?? 0.65,
    lockModelPerSession: Boolean(a.lockModelPerSession),
    lockedModel: null, lockedEffort: null, lockedIsReasoning: true,
    neuralStatus: { active: false, reason: neuralMode === 'off' ? 'off' : 'not_started' },
  }
}

function aaClient(session) {
  const { aaUrl, aaChannel } = session
  // A tool-supplied feed cannot borrow host credentials or poison the host's disk cache.
  let custom = Boolean(aaUrl)
  if (aaUrl && process.env.AA_CUSTOM_URL) {
    try { custom = aaUrl.href !== new URL(process.env.AA_CUSTOM_URL).href } catch { /* untrusted override */ }
  }
  return new AADualChannelClient({
    preferChannel: aaChannel, fetchImpl: directFetch,
    ...(custom
      ? { customUrl: aaUrl.href, customAuth: null, customApiKey: null, cachePath: null }
      : { cachePath: process.env.AMR_AA_CACHE_PATH || undefined }),
  })
}

// Only accept public identities and numeric metrics. Ignore arbitrary feed metadata,
// nested licensing/parameter objects, error messages and raw cache/health responses.
function publicModels(snapshot, client) {
  if (!snapshot) return []
  const privateValues = [client.apiKey, client.customAuth, client.customApiKey, client.customAuth?.split(/\s+/).at(-1)]
  for (const address of [client.customUrl, client.baseUrl]) {
    try { privateValues.push(...new URL(address).searchParams.values()) } catch { /* unconfigured */ }
  }
  const sensitive = privateValues.filter(v => v && v.length >= 4).map(v => v.toLowerCase())
  const safe = value => !sensitive.some(token => value.toLowerCase().includes(token))
  const metrics = obj => Object.fromEntries(Object.entries(obj ?? {}).filter(([, v]) => Number.isFinite(v) || typeof v === 'boolean'))
  const models = []
  for (const row of snapshot.models) {
    if (!modelIdentifier(row?.slug) || !safe(row.slug)) continue
    const name = publicLabel(row.name, row.slug)
    const creator = publicLabel(row.creator, 'unknown')
    models.push({
      slug: row.slug, id: modelIdentifier(row.id) && safe(row.id) ? row.id : row.slug,
      name: safe(name) ? name : row.slug, creator: safe(creator) ? creator : 'unknown',
      effortVariant: ['low', 'medium', 'high', 'xhigh', 'max'].includes(row.effortVariant) ? row.effortVariant : null,
      releaseDate: typeof row.releaseDate === 'string' && /^\d{4}-\d\d-\d\d/.test(row.releaseDate) ? row.releaseDate.slice(0, 10) : null,
      contextK: Number.isFinite(row.contextK) ? row.contextK : null,
      openWeights: typeof row.openWeights === 'boolean' ? row.openWeights : null,
      parameters: Number.isFinite(row.parameters) ? row.parameters : null,
      licensing: publicLabel(row.licensing) && safe(row.licensing) ? row.licensing : null,
      evaluations: metrics(row.evaluations), pricing: metrics(row.pricing), safety: metrics(row.safety),
      performance: metrics(row.performance), modalities: metrics(row.modalities),
    })
  }
  return models
}

async function loadPool(session, a, localModels) {
  let result = { ok: true, source: 'offline', snapshot: null }
  if (session.aaChannel !== 'offline') {
    const client = session.client ??= aaClient(session)
    result = a.action === 'sync'
      ? await client.sync({ channel: a.channel ?? session.aaChannel })
      : await client.getSnapshot({ forceRefresh: a.refresh, allowStaleWhileRevalidate: false })
  }
  const { snapshot, source, ok } = result
  const merged = mergeLiveAndLocalCatalog({ aaModels: publicModels(snapshot, session.client), localModels })
  const { liveAACount, localOnlyCount, totalCandidates, matchedLocalCount } = merged
  const timestamp = Date.parse(snapshot?.fetchedAt)
  const dataSource = {
    syncSource: source, liveAACount, localOnlyCount, totalCandidates, matchedLocalCount,
    channel: channels.includes(snapshot?.channel) ? snapshot.channel : null,
    sourceHost: publicHost(snapshot?.sourceHost),
    fetchedAt: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null,
  }
  return { ok, dataSource, candidates: merged.candidates }
}

function listPool({ candidates, dataSource }, a, hostContext, localModels) {
  const scoped = scopeCandidatesToPlatform({
    candidates,
    profile: hostContext?.profile,
    client: hostContext?.client,
    localCatalog: localModels,
    scope: a.scope ?? 'platform',
  })
  const provider = a.provider?.trim().toLowerCase()
  const filtered = scoped.candidates.filter(c => (!provider || c.provider === provider) &&
    (!a.region || c.region === a.region) && (!a.liveOnly || c.hasLiveAA))
  const models = filtered.slice(0, a.limit ?? 30).map(c => ({
    candidateId: c.candidateId, baseModelId: c.baseModelId, apiModel: c.apiModel,
    clientModelId: c.clientModelId ?? c.apiModel ?? c.baseModelId,
    name: c.name, provider: c.provider, region: c.region, tier: c.tier, effort: c.effort, source: c.source,
    hasLiveAA: c.hasLiveAA, dimensions: c.dimensions,
  }))
  return {
    ok: true, dataSource, platformPool: scoped.poolInfo,
    coreDimensions: CORE_DIMENSIONS, total: filtered.length, models,
  }
}

function validatedGates(gates) {
  if (!isObject(gates) || ![Object.prototype, null].includes(Object.getPrototypeOf(gates))) return null
  const result = {}
  for (const key of CORE_DIMENSIONS) {
    if (!Object.hasOwn(gates, key)) return null
    const value = gates[key]
    if (!Number.isFinite(value) || value < 0 || value > 1) return null
    result[key] = value
  }
  return result
}

async function rank(session, pool, a, sidecar, availableModels, hostContext, localModels) {
  const scoped = scopeCandidatesToPlatform({
    candidates: pool.candidates,
    availableModels,
    profile: hostContext?.profile,
    client: hostContext?.client,
    localCatalog: localModels,
    scope: a.scope ?? 'platform',
    synthesizeUnknown: false,
  })
  const useLock = Boolean(a.lockModel ?? session.lockModelPerSession)
  const adaptingEffortOnly = useLock && Boolean(session.lockedModel)
  const candidates = adaptingEffortOnly
    ? expandEffortVariantsForLockedModel(scoped.candidates, session.lockedModel, { localCatalog: localModels })
    : scoped.candidates

  let reason = a.useNeural === false ? 'request_disabled' : session.neuralMode === 'off' ? 'off' : null
  // Start only after the engine has found eligible candidates. Never forward raw scorer diagnostics.
  const neuralScorer = reason ? null : async input => {
    const ready = session.external ? { scorer: session.external } : await sidecar.start()
    reason = ready.reason ?? 'neural_unavailable'
    if (!ready.scorer) return { ok: false }
    const result = await ready.scorer(input)
    if (!result.ok || !result.scores.every(Number.isFinite)) return { ok: false }
    return {
      ok: true, scores: result.scores, solveProbs: result.solveProbs, latencyMs: result.latencyMs,
      dimensionGates: validatedGates(result.dimensionGates),
      predictedTask: neuralTasks.includes(result.predictedTask) ? result.predictedTask : null,
      predictedEffort: neuralEfforts.includes(result.predictedEffort) ? result.predictedEffort : null,
    }
  }
  const requestedWeight = a.neuralWeight ?? session.neuralWeight
  const report = await recommendJoint({
    prompt: a.prompt, preferences: a.preferences, candidates,
    topK: adaptingEffortOnly ? Math.max(4, a.topK ?? 4) : a.topK,
    maxPerFamily: adaptingEffortOnly ? 4 : a.maxPerFamily,
    neuralScorer,
    neuralWeight: adaptingEffortOnly ? Math.min(requestedWeight, 0.35) : requestedWeight,
  })
  const { ok, coreDimensions, engine, profile, preferences, safetyFloor, recommendations } = report
  const status = report.neuralStatus
  const neuralStatus = status?.active
    ? {
        active: true, latencyMs: status.latencyMs, blendWeight: status.blendWeight,
        learnedDimensionGates: status.learnedDimensionGates,
        predictedTask: status.predictedTask, predictedEffort: status.predictedEffort,
      }
    : { active: false, reason: reason ?? 'no_eligible_candidates' }
  if (a.useNeural !== false && ok) session.neuralStatus = neuralStatus
  const poolStats = report.poolStats ?? {
    totalCandidates: candidates.length, eligibleCandidates: 0, excludedCandidates: report.excludedCount,
    dedupedVariants: 0, maxPerFamily: a.maxPerFamily ?? 1,
  }

  let sessionLock = null
  const top = ok && recommendations?.length ? recommendations[0] : null
  if (useLock && top) {
    const wireModel = top.clientModelId || top.apiModel || top.modelId
    if (adaptingEffortOnly) {
      const previousEffort = session.lockedEffort
      const effortChanged = top.effort !== previousEffort
      session.lockedEffort = top.effort
      sessionLock = {
        status: effortChanged ? 'effort_adapted' : 'held',
        lockedModel: session.lockedModel,
        previousEffort,
        effort: top.effort,
        effortChanged,
        oneModelPerSession: true,
      }
    } else {
      session.lockedModel = wireModel
      session.lockedEffort = top.effort
      session.lockedIsReasoning = Boolean(top.isReasoningModel)
      sessionLock = {
        status: 'pinned',
        lockedModel: wireModel,
        previousEffort: null,
        effort: top.effort,
        effortChanged: false,
        oneModelPerSession: true,
      }
    }
  }

  const platformDispatch = top
    ? buildPlatformDispatch(top, {
        client: hostContext?.client,
        profile: hostContext?.profile,
        safetyCritical: Boolean(safetyFloor?.safetyCritical),
      })
    : null

  return {
    ok, dataSource: pool.dataSource, platformPool: scoped.poolInfo, platformDispatch,
    ...(sessionLock ? { sessionLock } : {}),
    coreDimensions, engine, neuralStatus, profile, preferences,
    safetyFloor, poolStats, recommendations, ...(ok ? {} : { error: report.error }),
  }
}

export class LiveSessions {
  sessions = new Map()
  sidecar = new LocalSidecar()

  constructor({ localModels = null, defaultAvailableModels = null, getHostContext = null } = {}) {
    this.localModels = localModels
    this.defaultAvailableModels = defaultAvailableModels
    this.getHostContext = typeof getHostContext === 'function' ? getHostContext : () => ({ client: null, profile: null })
  }

  needsSidecar() {
    return [...this.sessions.values()].some(s => !s.external && s.neuralMode !== 'off')
  }

  kill() { this.sidecar.kill() }

  async close() {
    this.sessions.clear()
    await this.sidecar.stop()
  }

  async call(name, a) {
    const control = name === 'live_recommender_session'
    if (control && a.action === 'enable' && a.confirmUserRequest !== true) {
      throw new TypeError('confirmUserRequest must be true and set only when the user explicitly requests enabling live recommender in this session')
    }
    if (a.sessionId !== undefined) validate(a.sessionId, sessionId, 'sessionId')
    const key = sessionKey(a.sessionId?.trim() ?? 'default')
    let session = this.sessions.get(key)
    if (!control && !session) {
      return {
        ok: false, enabled: false, code: 'SESSION_FEATURE_DISABLED', sessionId: key,
        message: '该会话尚未开启实时五维模型推荐功能。仅当用户在当前会话明确要求开启时，才可调用 live_recommender_session(action="enable", confirmUserRequest=true)。',
      }
    }
    validate(a, LIVE_SCHEMAS[name])
    if (control) {
      const aaUrl = a.aaUrl && endpoint(a.aaUrl)
      const neuralUrl = a.neuralUrl && endpoint(a.neuralUrl, true)
      if (a.action === 'enable') {
        session = createSession(a, aaUrl, neuralUrl)
        this.sessions.set(key, session)
        if (!this.needsSidecar()) await this.sidecar.stop()
        if (a.warmupNeural && session.neuralMode !== 'off') {
          if (session.external) {
            session.neuralStatus = (await session.external.health()).ok === true
              ? { active: true } : { active: false, reason: 'neural_unavailable' }
          } else {
            const ready = await this.sidecar.start()
            session.neuralStatus = ready.scorer ? { active: true } : { active: false, reason: ready.reason }
          }
        }
      } else if (a.action === 'disable') {
        this.sessions.delete(key)
        if (!this.needsSidecar()) await this.sidecar.stop()
        session = null
      }
      const status = { ok: true, sessionId: key, enabled: Boolean(session) }
      if (!session) return status
      const { aaChannel, neuralMode, neuralWeight, neuralStatus, lockModelPerSession, lockedModel, lockedEffort } = session
      return {
        ...status, aaChannel, configuredHost: publicHost(session.aaUrl?.host), neuralMode, neuralWeight,
        lockModelPerSession, lockedModel, lockedEffort, neuralStatus,
      }
    }

    const availableModels = a.availableModels ?? this.defaultAvailableModels
    if (name === 'recommend_models_live' && availableModels != null &&
        (!Array.isArray(availableModels) || !availableModels.length ||
         !availableModels.every(id => typeof id === 'string' && modelIdentifier(id.trim())))) {
      throw new TypeError('Invalid model whitelist')
    }
    if (a.preferences?.providers?.some(p => !publicLabel(p.trim()))) throw new TypeError('Invalid provider')
    const base = { sessionId: key, enabled: true }
    if (a.action === 'sync' && session.aaChannel === 'offline') {
      return { ...base, ok: false, code: 'OFFLINE_MODE' }
    }
    try {
      const pool = await loadPool(session, a, this.localModels)
      if (this.sessions.get(key) !== session) return { ok: false, sessionId: key, code: 'SESSION_CHANGED' }
      if (a.action === 'sync') {
        return { ...base, ok: pool.ok, source: pool.dataSource.syncSource, dataSource: pool.dataSource,
          ...(pool.ok ? {} : { code: 'AA_SYNC_FAILED' }) }
      }
      const hostContext = this.getHostContext()
      const result = name === 'sync_aa_models'
        ? listPool(pool, a, hostContext, this.localModels)
        : await rank(session, pool, a, this.sidecar, availableModels, hostContext, this.localModels)
      return { ...base, ...result }
    } catch {
      // The MCP adapter forwards TypeError messages verbatim. Expose validation errors only.
      throw new Error('Live recommendation unavailable')
    }
  }
}
