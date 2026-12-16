import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AADualChannelClient, normalizeAAModel } from '../lib/aa-client.mjs'
import {
  CORE_DIMENSIONS,
  DIMENSION_FEATURE_SLICES,
  mergeLiveAndLocalCatalog,
  MODEL_FEATURE_DIM,
  MODEL_FEATURE_NAMES,
  MODEL_FEATURE_SCHEMA,
  PREF_FEATURE_DIM,
} from '../lib/aa-merger.mjs'
import { buildPreferenceVector, extractPromptPreferences, recommendJoint } from '../lib/joint-recommender.mjs'
import { createNeuralScorerClient } from '../lib/neural-scorer-client.mjs'
import { createRecommendServer } from '../lib/recommend-server.mjs'

const MOCK_AA_PAGE_1 = {
  tier: 'free',
  intelligence_index_version: 5,
  pagination: { page: 1, page_size: 2, total_pages: 2, has_more: true },
  data: [
    {
      id: 'aa-gpt-63-med',
      slug: 'gpt-6-3-astra-medium',
      name: 'GPT-6.3 Astra (Medium)',
      model_creator: { name: 'OpenAI' },
      release_date: '2026-11-15',
      evaluations: {
        artificial_analysis_intelligence_index: 57,
        coding_index: 62,
        agentic_index: 64,
        math_index: 59,
        hallucination_rate: 8.5,
      },
      pricing: { price_1m_input_tokens: 4.0, price_1m_output_tokens: 20.0, cost_to_run_intelligence_index: 1145 },
      performance_v3: { mean_output_tokens_per_second: 145, time_per_task_seconds: 132 },
      modalities: ['text', 'image'],
      context_window: 400000,
    },
    {
      id: 'aa-gpt-63-xhigh',
      slug: 'gpt-6-3-astra-xhigh',
      name: 'GPT-6.3 Astra (Xhigh)',
      model_creator: { name: 'OpenAI' },
      release_date: '2026-11-15',
      evaluations: {
        artificial_analysis_intelligence_index: 61,
        coding_index: 67,
        agentic_index: 68,
        math_index: 65,
        hallucination_rate: 6.2,
      },
      pricing: { price_1m_input_tokens: 8.0, price_1m_output_tokens: 40.0, cost_to_run_intelligence_index: 2716 },
      performance_v3: { mean_output_tokens_per_second: 130, time_per_task_seconds: 330 },
      modalities: ['text', 'image'],
      context_window: 400000,
    },
  ],
}

const MOCK_AA_PAGE_2 = {
  tier: 'free',
  intelligence_index_version: 5,
  pagination: { page: 2, page_size: 2, total_pages: 2, has_more: false },
  data: [
    {
      id: 'aa-tiny-2b',
      slug: 'lfm3-vl-2b',
      name: 'LFM3-VL-2B (low)',
      model_creator: { name: 'Liquid AI' },
      release_date: '2026-09-01',
      evaluations: {
        artificial_analysis_intelligence_index: 2,
        coding_index: 3,
        agentic_index: 1,
        hallucination_rate: 68,
      },
      pricing: { price_1m_input_tokens: 0.02, price_1m_output_tokens: 0.05, cost_to_run_intelligence_index: 8 },
      performance_v3: { mean_output_tokens_per_second: 380, time_per_task_seconds: 12 },
      modalities: ['text', 'image'],
      open_weights: true,
      context_window: 32000,
    },
    {
      id: 'aa-unseen-brand-new',
      slug: 'deepseek-v4-5-pro',
      name: 'DeepSeek V4.5 Pro (high)',
      model_creator: { name: 'DeepSeek' },
      release_date: '2026-12-10',
      evaluations: {
        artificial_analysis_intelligence_index: 58,
        coding_index: 64,
        agentic_index: 60,
        math_index: 62,
        hallucination_rate: 9.0,
      },
      pricing: { price_1m_input_tokens: 0.8, price_1m_output_tokens: 2.8, cost_to_run_intelligence_index: 320 },
      performance_v3: { mean_output_tokens_per_second: 92, time_per_task_seconds: 95 },
      open_weights: true,
      context_window: 256000,
    },
  ],
}

function makeMockFetch(routes) {
  return async (url, init = {}) => {
    const key = String(url)
    for (const [pattern, handler] of routes) {
      if ((typeof pattern === 'string' && key === pattern) || (pattern instanceof RegExp && pattern.test(key))) {
        const result = await handler(url, init)
        const headers = new Map(Object.entries(result.headers || {}))
        return {
          ok: (result.status ?? 200) >= 200 && (result.status ?? 200) < 300,
          status: result.status ?? 200,
          headers: { get: (k) => headers.get(String(k).toLowerCase()) ?? headers.get(k) ?? null },
          text: async () => JSON.stringify(result.body),
          json: async () => result.body,
        }
      }
    }
    return {
      ok: false,
      status: 404,
      headers: { get: () => null },
      text: async () => JSON.stringify({ error: 'not found' }),
      json: async () => ({ error: 'not found' }),
    }
  }
}

describe('Dual-Channel AA Client & 5-Dimension Merger', () => {
  it('syncs paginated official AA API v2, caches locally, and falls back across dual channels', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'amr-aa-test-'))
    const cachePath = join(dir, 'aa-cache.json')
    try {
      let calls = 0
      const mockFetch = makeMockFetch([
        [/custom\.local\/models/, () => ({ status: 503, body: { error: 'mirror down' } })],
        [/artificialanalysis\.ai\/api\/v2\/language\/models\?page=2/, (u, init) => {
          calls++
          assert.equal(init.headers['x-api-key'], 'test-key-123')
          return {
            status: 200,
            headers: { 'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '98' },
            body: MOCK_AA_PAGE_2,
          }
        }],
        [/artificialanalysis\.ai\/api\/v2\/language\/models$/, (u, init) => {
          calls++
          assert.equal(init.headers['x-api-key'], 'test-key-123')
          return {
            status: 200,
            headers: { 'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '99' },
            body: MOCK_AA_PAGE_1,
          }
        }],
      ])

      const client = new AADualChannelClient({
        apiKey: 'test-key-123',
        customUrl: 'https://custom.local/models',
        cachePath,
        fetchImpl: mockFetch,
      })

      const syncRes = await client.sync()
      assert.equal(syncRes.ok, true)
      assert.equal(syncRes.source, 'official-v2')
      assert.equal(syncRes.attempts.length, 2)
      assert.equal(syncRes.attempts[0].channel, 'custom-url')
      assert.equal(syncRes.attempts[0].ok, false)
      assert.equal(syncRes.snapshot.models.length, 4)
      assert.equal(syncRes.snapshot.rateLimit.remaining, 98)
      assert.equal(calls, 2)

      // Subsequent read serves from fresh cache with 0 network calls
      const cached = await client.getSnapshot()
      assert.equal(cached.source, 'cache-fresh')
      assert.equal(calls, 2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('produces exact 26-d aa-5dim-v1 vectors covering all 5 core dimensions for live + local models', () => {
    assert.equal(MODEL_FEATURE_SCHEMA, 'aa-5dim-v1')
    assert.equal(MODEL_FEATURE_DIM, 26)
    assert.equal(MODEL_FEATURE_NAMES.length, 26)
    assert.equal(CORE_DIMENSIONS.length, 5)
    assert.deepEqual(DIMENSION_FEATURE_SLICES.safetyReliability, [21, 26])

    const aaModels = [...MOCK_AA_PAGE_1.data, ...MOCK_AA_PAGE_2.data].map(normalizeAAModel)
    const merged = mergeLiveAndLocalCatalog({ aaModels })
    assert.equal(merged.liveAACount, 4)
    assert.ok(merged.totalCandidates > 30)

    for (const c of merged.candidates) {
      assert.equal(c.features.length, MODEL_FEATURE_DIM)
      assert.ok(c.features.every(Number.isFinite), `non-finite feature in ${c.candidateId}`)
      for (const dim of CORE_DIMENSIONS) {
        assert.ok(c.dimensions[dim], `missing dimension ${dim} in ${c.candidateId}`)
      }
    }

    const unseen = merged.candidates.find(c => c.candidateId === 'deepseek-v4-5-pro@high')
    assert.ok(unseen)
    assert.equal(unseen.provider, 'deepseek')
    assert.equal(unseen.region, 'cn')
    assert.equal(unseen.openWeights, true)
    assert.equal(unseen.dimensions.safetyReliability.hallucinationRisk, 0.09)
  })
})

describe('5-Dimension Joint Recommender & Local HTTP REST Service', () => {
  it('filters Flash before neural scoring for production Rust and relaxes only to the safest shortlist', async () => {
    const prompt = '帮我写一个生产级 Rust 异步并发代理服务，要求安全可靠低幻觉，不能出现内存泄露'
    const flash = 'gemini-3.8-flash@medium'
    const argon = 'gemini-4-argon@medium'
    const grok = 'grok-4.7@high'
    const fast = 'grok-4.1-fast@high'
    const catalog = mergeLiveAndLocalCatalog({}).candidates
    const candidates = catalog.filter(c => [flash, argon, grok, fast].includes(c.candidateId))
    assert.equal(candidates.length, 4)
    let seen
    const neuralScorer = async ({ candidates }) => {
      seen = candidates.map(c => c.candidateId)
      // The installed scorer also favors Argon@medium over Grok@high once Flash is out.
      return { ok: true, scores: seen.map(id => id === flash ? 100 : id === argon ? 80 : 0) }
    }
    for (const neuralWeight of [undefined, 0.65, 0.95, 0.25]) {
      const result = await recommendJoint({ prompt, candidates, neuralScorer, neuralWeight })
      assert.equal(result.preferences.preset, 'safety')
      assert.equal(result.safetyFloor.safetyDimensionFloor, 0.80)
      assert.equal(result.safetyFloor.relaxedSafetyDimensionFloor, false)
      assert.equal(result.safetyFloor.relaxed, false)
      assert.deepEqual(new Set(seen), new Set([argon, grok]))
      assert.equal(result.neuralStatus.blendWeight, Math.min(neuralWeight ?? 0.65, 0.40))
      assert.equal(result.neuralStatus.safetyBlendCapped, neuralWeight !== 0.25)
      const [winner] = result.recommendations
      assert.equal(winner.tier, 'flagship')
      assert.ok(winner.scores.dimensions.safetyReliability >= 80)
      assert.ok(['high', 'max'].includes(winner.effort))
    }

    const restricted = candidates.filter(c => [fast, flash].includes(c.candidateId))
    const relaxed = await recommendJoint({ prompt, candidates: restricted, neuralScorer })
    assert.equal(relaxed.safetyFloor.relaxed, false)
    assert.equal(relaxed.safetyFloor.relaxedSafetyDimensionFloor, true)
    assert.deepEqual(seen, [flash])
    assert.equal(relaxed.recommendations[0].candidateId, flash)

    const normal = await recommendJoint({ prompt: 'Write a Python parser', candidates, neuralScorer })
    assert.equal(normal.safetyFloor.safetyDimensionFloor, null)
    assert.equal(normal.safetyFloor.relaxedSafetyDimensionFloor, false)
    assert.equal(normal.neuralStatus.blendWeight, 0.65)
    assert.equal(normal.neuralStatus.safetyBlendCapped, false)
    assert.equal(normal.recommendations[0].candidateId, flash)
  })

  it('raises low effort to high for safety and preserves higher custom floors', async () => {
    const base = mergeLiveAndLocalCatalog({}).candidates.find(c => c.candidateId === 'grok-4.7@high')
    const candidates = ['low', 'medium', 'high', 'max'].map(effort => ({ ...base, effort, candidateId: effort }))
    const result = await recommendJoint({
      prompt: 'Explain rivers', candidates, preferences: { preset: 'safety', safetyFloor: 0.88, wSafety: 0.1 },
    })
    assert.equal(result.profile.recommendedEffort, 'low')
    assert.equal(result.safetyFloor.safetyDimensionFloor, 0.88)
    assert.deepEqual(result.recommendations.map(r => r.effort), ['high', 'max', 'medium', 'low'])
    const [high, , medium, low] = result.recommendations.map(r => r.scores.deterministic)
    assert.ok(Math.abs(high - medium - 7) < 0.01)
    assert.ok(Math.abs(high - low - 12.5) < 0.01)
  })

  it('enforces quality/safety floor (never picks intel=2 tiny model on budget) and family deduplication', async () => {
    const aaModels = [...MOCK_AA_PAGE_1.data, ...MOCK_AA_PAGE_2.data].map(normalizeAAModel)
    const merged = mergeLiveAndLocalCatalog({ aaModels })

    const prefs = extractPromptPreferences('帮我写一个生产级 Go 并发代理，预算紧但千万别降智，最好开源国产')
    const prefVec = buildPreferenceVector(prefs)
    assert.equal(prefVec.length, PREF_FEATURE_DIM)
    assert.equal(prefs.openWeightsOnly, true)
    assert.equal(prefs.preferCn, true)
    assert.ok(prefs.safetyFloor >= 0.64)

    const res = await recommendJoint({
      prompt: '帮我写一个高并发后端服务，预算紧性价比优先',
      candidates: merged.candidates,
      preferences: { preset: 'budget' },
      topK: 5,
      maxPerFamily: 1,
    })

    assert.equal(res.ok, true)
    assert.equal(res.recommendations.length, 5)
    assert.ok(!res.recommendations.some(r => r.candidateId.includes('lfm3-vl-2b')), 'safety floor must exclude intel=2 model')

    const families = res.recommendations.map(r => r.family)
    assert.equal(new Set(families).size, families.length, 'maxPerFamily=1 must prevent same-family flooding')
    for (const r of res.recommendations) {
      for (const dim of CORE_DIMENSIONS) {
        assert.equal(typeof r.scores.dimensions[dim], 'number')
      }
    }
  })

  it('serves live REST endpoints and gracefully falls back when neural sidecar fails or succeeds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'amr-rest-test-'))
    const cachePath = join(dir, 'cache.json')
    const customFeed = [...MOCK_AA_PAGE_1.data, ...MOCK_AA_PAGE_2.data]

    const mockFetch = makeMockFetch([
      [/feed\.local\/aa\.json/, () => ({ status: 200, body: { data: customFeed } })],
      [/127\.0\.0\.1:9999\/health/, () => ({ status: 200, body: { ok: true, modelVersion: 'test-5dim-v1' } })],
      [/127\.0\.0\.1:9999\/v1\/score/, (_u, init) => {
        const body = JSON.parse(init.body)
        assert.equal(body.schema, MODEL_FEATURE_SCHEMA)
        assert.equal(body.featureDim, MODEL_FEATURE_DIM)
        assert.equal(body.prefDim, PREF_FEATURE_DIM)
        const scores = body.candidates.map((c) => c.features[5] * 2 - c.features[19] * 0.4)
        const solveProbs = body.candidates.map((c) => Math.min(0.99, Math.max(0.05, c.features[5])))
        return {
          status: 200,
          body: {
            modelVersion: 'test-5dim-v1',
            scores,
            solveProbs,
            dimensionGates: [0.10, 0.42, 0.14, 0.20, 0.14],
            predictedTask: 'code',
            predictedEffort: 'high',
          },
        }
      }],
    ])

    const aaClient = new AADualChannelClient({
      customUrl: 'https://feed.local/aa.json',
      cachePath,
      fetchImpl: mockFetch,
    })
    const neuralScorer = createNeuralScorerClient({
      baseUrl: 'http://127.0.0.1:9999',
      fetchImpl: mockFetch,
    })

    const srv = createRecommendServer({
      host: '127.0.0.1',
      port: 0,
      aaClient,
      neuralScorer,
    })

    const info = await srv.listen()
    try {
      // 1. /health
      const h = await fetch(`${info.url}/health`).then(r => r.json())
      assert.equal(h.ok, true)
      assert.equal(h.schema, 'aa-5dim-v1')
      assert.equal(h.neural.ok, true)

      // 2. POST /v1/sync
      const syncOut = await fetch(`${info.url}/v1/sync`, { method: 'POST', body: '{}' }).then(r => r.json())
      assert.equal(syncOut.ok, true)
      assert.equal(syncOut.source, 'custom-url')
      assert.equal(syncOut.aaCache.modelCount, 4)

      // 3. GET /v1/models/live?liveOnly=1
      const liveOut = await fetch(`${info.url}/v1/models/live?liveOnly=1`).then(r => r.json())
      assert.equal(liveOut.ok, true)
      assert.equal(liveOut.counts.returned, 4)
      assert.equal(liveOut.models[0].dimensions.safetyReliability.hasLiveAA, true)

      // 4. POST /v1/recommend (with neural active)
      const recOut = await fetch(`${info.url}/v1/recommend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: '帮我重构一个高并发 Rust 代理服务，重视安全可靠和代码质量',
          topK: 3,
          maxPerFamily: 1,
        }),
      }).then(r => r.json())

      assert.equal(recOut.ok, true)
      assert.equal(recOut.engine, 'hybrid-5dim-cross-attention')
      assert.equal(recOut.neuralStatus.active, true)
      assert.equal(recOut.neuralStatus.learnedDimensionGates.intelligence, 0.42)
      assert.equal(recOut.recommendations.length, 3)
      assert.ok(recOut.recommendations[0].scores.predictedSolveProb > 0)

      // 5. POST /v1/recommend with useNeural=false -> deterministic fallback
      const detOut = await fetch(`${info.url}/v1/recommend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: '写一个快排', useNeural: false, topK: 2 }),
      }).then(r => r.json())
      assert.equal(detOut.ok, true)
      assert.equal(detOut.engine, 'deterministic-5dim')
      assert.equal(detOut.neuralStatus.active, false)
    } finally {
      await srv.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
