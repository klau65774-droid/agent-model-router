// Zero-dependency local HTTP REST service for dual-channel Artificial Analysis live sync
// and 5-Dimension (Model x Effort) hybrid neural + deterministic recommendations.
// Strictly binds to loopback (127.0.0.1 / localhost / ::1) by default.

import http from 'node:http'
import { AADualChannelClient } from './aa-client.mjs'
import { CORE_DIMENSIONS, mergeLiveAndLocalCatalog, MODEL_FEATURE_DIM, MODEL_FEATURE_SCHEMA } from './aa-merger.mjs'
import { recommendJoint } from './joint-recommender.mjs'
import { createNeuralScorerClient } from './neural-scorer-client.mjs'

const MAX_BODY_BYTES = 1024 * 1024 // 1 MB JSON body cap

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload, null, 2)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    req.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        const err = new Error('Request body exceeds 1 MB limit')
        err.statusCode = 413
        reject(err)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object')
          err.statusCode = 400
          return reject(err)
        }
        resolve(parsed)
      } catch {
        const err = new Error('Invalid JSON request body')
        err.statusCode = 400
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

/**
 * Create a local loopback HTTP REST service exposing:
 *   GET  /health            -> service + AA cache + neural sidecar health
 *   GET  /v1/models/live    -> merged 5-dimension `(Model x Effort)` candidate pool
 *   POST /v1/sync           -> manually trigger dual-channel AA sync (official v2 or custom URL)
 *   POST /v1/recommend      -> natural-language + 5-dimension hybrid recommendation
 */
export function createRecommendServer({
  host = '127.0.0.1',
  port = 0,
  aaClient = null,
  aaOptions = {},
  localModels = null,
  neuralUrl = process.env.AMR_NEURAL_URL || null,
  neuralScorer = null,
  neuralWeight = 0.65,
  expandLocalEfforts = true,
} = {}) {
  if (!isLoopbackHost(host)) {
    throw new TypeError('Recommend server only binds to loopback addresses (127.0.0.1 / localhost / ::1)')
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new TypeError('port must be an integer between 0 and 65535')
  }

  const client = aaClient || new AADualChannelClient(aaOptions)
  const scorer = neuralScorer || (neuralUrl ? createNeuralScorerClient({ baseUrl: neuralUrl }) : null)

  async function loadMergedPool({ forceRefresh = false } = {}) {
    const syncRes = await client.getSnapshot({ forceRefresh })
    const aaModels = syncRes.snapshot?.models || []
    const merged = mergeLiveAndLocalCatalog({
      aaModels,
      localModels,
      expandLocalEfforts,
    })
    return { syncRes, merged }
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    const pathname = urlObj.pathname
    const method = (req.method || 'GET').toUpperCase()

    try {
      // GET /health
      if (method === 'GET' && pathname === '/health') {
        const neuralHealth = scorer && typeof scorer.health === 'function'
          ? await scorer.health()
          : { ok: Boolean(scorer), mode: scorer ? 'in-process' : 'disabled' }
        return sendJson(res, 200, {
          ok: true,
          service: 'agent-model-router-recommend-api',
          schema: MODEL_FEATURE_SCHEMA,
          featureDim: MODEL_FEATURE_DIM,
          coreDimensions: CORE_DIMENSIONS,
          aaCache: client.cacheStatus(),
          neural: neuralHealth,
        })
      }

      // GET /v1/models/live
      if (method === 'GET' && pathname === '/v1/models/live') {
        const refresh = urlObj.searchParams.get('refresh') === 'true' || urlObj.searchParams.get('refresh') === '1'
        const provider = urlObj.searchParams.get('provider')?.toLowerCase() || null
        const region = urlObj.searchParams.get('region')?.toLowerCase() || null
        const liveOnly = urlObj.searchParams.get('liveOnly') === 'true' || urlObj.searchParams.get('liveOnly') === '1'
        const includeFeatures = urlObj.searchParams.get('includeFeatures') === 'true' || urlObj.searchParams.get('includeFeatures') === '1'

        const { syncRes, merged } = await loadMergedPool({ forceRefresh: refresh })
        let items = merged.candidates
        if (provider) items = items.filter(c => c.provider === provider)
        if (region) items = items.filter(c => c.region === region)
        if (liveOnly) items = items.filter(c => c.hasLiveAA)

        const formatted = includeFeatures
          ? items
          : items.map(({ features: _f, ...rest }) => rest)

        return sendJson(res, 200, {
          ok: true,
          schema: merged.schema,
          coreDimensions: CORE_DIMENSIONS,
          syncSource: syncRes.source,
          aaCache: client.cacheStatus(),
          counts: {
            returned: formatted.length,
            totalPool: merged.totalCandidates,
            liveAA: merged.liveAACount,
            localOnly: merged.localOnlyCount,
            matchedLocal: merged.matchedLocalCount,
          },
          models: formatted,
        })
      }

      // POST /v1/sync
      if (method === 'POST' && pathname === '/v1/sync') {
        const body = await readJsonBody(req)
        const syncRes = await client.sync({
          channel: body.channel ?? null,
          customUrl: body.customUrl ?? null,
          apiKey: body.apiKey ?? null,
        })
        const status = syncRes.ok ? 200 : 502
        return sendJson(res, status, {
          ok: syncRes.ok,
          source: syncRes.source,
          error: syncRes.error,
          attempts: syncRes.attempts,
          aaCache: client.cacheStatus(),
        })
      }

      // POST /v1/recommend
      if (method === 'POST' && pathname === '/v1/recommend') {
        const body = await readJsonBody(req)
        const prompt = typeof body.prompt === 'string' ? body.prompt : ''
        const preferences = (body.preferences && typeof body.preferences === 'object') ? body.preferences : {}
        const topK = body.topK ?? 5
        const maxPerFamily = body.maxPerFamily ?? 1
        const forceRefresh = Boolean(body.refresh)
        const useNeural = body.useNeural !== false
        const effWeight = body.neuralWeight !== undefined ? Number(body.neuralWeight) : neuralWeight

        const { syncRes, merged } = await loadMergedPool({ forceRefresh })
        const rec = await recommendJoint({
          prompt,
          candidates: merged.candidates,
          preferences,
          topK,
          maxPerFamily,
          neuralScorer: useNeural ? scorer : null,
          neuralWeight: effWeight,
          suppliedContext: body.context,
        })

        return sendJson(res, rec.ok ? 200 : 422, {
          ...rec,
          dataSource: {
            syncSource: syncRes.source,
            liveAACount: merged.liveAACount,
            localOnlyCount: merged.localOnlyCount,
            fetchedAt: syncRes.snapshot?.fetchedAt ?? null,
          },
        })
      }

      return sendJson(res, 404, {
        ok: false,
        error: 'Not Found',
        endpoints: [
          'GET /health',
          'GET /v1/models/live',
          'POST /v1/sync',
          'POST /v1/recommend',
        ],
      })
    } catch (err) {
      const code = err?.statusCode && Number.isInteger(err.statusCode) ? err.statusCode : 500
      return sendJson(res, code, {
        ok: false,
        error: err?.message || 'Internal server error',
      })
    }
  })

  return {
    server,
    aaClient: client,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.off('error', reject)
          const addr = server.address()
          const actualPort = typeof addr === 'object' && addr ? addr.port : port
          const displayHost = host.includes(':') ? `[${host}]` : host
          resolve({
            host,
            port: actualPort,
            url: `http://${displayHost}:${actualPort}`,
            schema: MODEL_FEATURE_SCHEMA,
            coreDimensions: CORE_DIMENSIONS,
            neuralConfigured: Boolean(scorer),
            configuredAAChannels: client.configuredChannels(),
          })
        })
      })
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}
