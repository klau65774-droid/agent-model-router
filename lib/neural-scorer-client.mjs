// Zero-dependency HTTP client bridging Node.js recommender to the local ONNX
// 5-Dimension Cross-Attention neural decision sidecar (`neural/infer_server.py`).
// Enforces loopback-only default safety, tight timeout, and graceful deterministic fallback.

import { CORE_DIMENSIONS, MODEL_FEATURE_DIM, MODEL_FEATURE_SCHEMA, PREF_FEATURE_DIM } from './aa-merger.mjs'

export const DEFAULT_NEURAL_TIMEOUT_MS = 1800

function normalizeEndpoint(raw) {
  if (!raw || typeof raw !== 'string') return null
  let u
  try {
    u = new URL(raw.trim())
  } catch {
    throw new TypeError(`Invalid neural scorer URL: ${raw}`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new TypeError('Neural scorer URL must use http: or https:')
  }
  return u.toString().replace(/\/+$/, '')
}

/**
 * Create a resilient async scorer function compatible with `recommendJoint({ neuralScorer })`.
 */
export function createNeuralScorerClient({
  baseUrl = process.env.AMR_NEURAL_URL || null,
  timeoutMs = DEFAULT_NEURAL_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const endpoint = baseUrl ? normalizeEndpoint(baseUrl) : null
  if (!endpoint) return null

  const score = async ({ prompt, prefVector, candidates }) => {
    if (typeof fetchImpl !== 'function') {
      return { ok: false, error: 'fetch_unavailable' }
    }
    if (!Array.isArray(candidates) || !candidates.length) {
      return { ok: false, error: 'empty_candidates' }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const started = performance.now()
    try {
      const res = await fetchImpl(`${endpoint}/v1/score`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          schema: MODEL_FEATURE_SCHEMA,
          featureDim: MODEL_FEATURE_DIM,
          prefDim: PREF_FEATURE_DIM,
          prompt: String(prompt || ''),
          prefVector,
          candidates: candidates.map(c => ({
            candidateId: c.candidateId,
            features: c.features,
          })),
        }),
        signal: controller.signal,
      })
      if (!res.ok) {
        return { ok: false, error: `neural_http_${res.status}` }
      }
      const data = await res.json()
      if (!data || !Array.isArray(data.scores) || data.scores.length !== candidates.length) {
        return { ok: false, error: 'neural_payload_shape_mismatch' }
      }
      const latencyMs = Number((performance.now() - started).toFixed(2))
      let dimensionGates = null
      if (Array.isArray(data.dimensionGates) && data.dimensionGates.length === CORE_DIMENSIONS.length) {
        dimensionGates = {}
        CORE_DIMENSIONS.forEach((dim, idx) => {
          dimensionGates[dim] = Number(Number(data.dimensionGates[idx]).toFixed(4))
        })
      } else if (data.dimensionGates && typeof data.dimensionGates === 'object') {
        dimensionGates = data.dimensionGates
      }
      return {
        ok: true,
        modelVersion: data.modelVersion || 'router-5dim-cross-attn-v1',
        latencyMs,
        scores: data.scores.map(Number),
        solveProbs: Array.isArray(data.solveProbs) ? data.solveProbs.map(Number) : null,
        dimensionGates,
        predictedTask: data.predictedTask ?? null,
        predictedEffort: data.predictedEffort ?? null,
      }
    } catch (err) {
      const msg = err?.name === 'AbortError' ? `neural_timeout_${timeoutMs}ms` : (err?.message || 'neural_fetch_error')
      return { ok: false, error: msg }
    } finally {
      clearTimeout(timer)
    }
  }

  score.health = async () => {
    if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch_unavailable' }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 1000))
    try {
      const res = await fetchImpl(`${endpoint}/health`, { method: 'GET', signal: controller.signal })
      if (!res.ok) return { ok: false, status: res.status }
      const body = await res.json()
      return { ok: true, endpoint, ...body }
    } catch (err) {
      return { ok: false, endpoint, error: err?.name === 'AbortError' ? 'timeout' : err?.message }
    } finally {
      clearTimeout(timer)
    }
  }

  score.endpoint = endpoint
  return score
}
