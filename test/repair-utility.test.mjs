import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { decide, explainRoute, modelsFor } from '../router.mjs'
import { extractRepairFeatures, FEATURE_SCHEMA, MAX_BODY_CHARS, MIN_BODY_CHARS } from '../lib/repair-features.mjs'
import { resolveCandidatePoolMeta, resolveRepairModelMeta } from '../lib/repair-model-meta.mjs'
import { applyRepairUtility, loadRepairBundle, scoreRepairCandidates, validateRepairBundle } from '../lib/repair-utility.mjs'

const PREFIX = 'Fix the bug in this repository and keep existing tests passing.\n\n'
const REALISTIC_ISSUE = PREFIX + [
  'QuerySet.annotate() fails to preserve ordering when combined with distinct() on related fields.',
  '',
  'In src/db/models/query.py, calling `qs.annotate(total=Count("items")).distinct()` drops the default Meta.ordering',
  'when a downstream filter references `item__parent__id`. Existing SQL compiler logic in src/db/models/sql/compiler.py',
  'assumes `get_order_by()` only inspects direct field references and omits annotated expressions.',
  '',
  '```python',
  'qs = Order.objects.annotate(n=Count("lines")).distinct()',
  'assert list(qs) == expected_orders',
  '```',
  '',
  'Expected behavior: preserve deterministic ordering without duplicating rows across JOIN paths.',
].join('\n')

const CLAUDE_POOL = ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-5']

test('B7 feature extraction enforces [128, 32768] bounds and scans adversarial input in bounded time', () => {
  assert.equal(extractRepairFeatures('Fix the parser crash.').ok, false)
  assert.equal(extractRepairFeatures('Fix the parser crash.').reason, 'body_too_short')

  const valid = extractRepairFeatures(REALISTIC_ISSUE)
  assert.equal(valid.ok, true)
  assert.equal(valid.schema, FEATURE_SCHEMA)
  assert.equal(valid.values.length, 7)
  assert.ok(valid.values.every(Number.isFinite))
  assert.ok(valid.charLength >= MIN_BODY_CHARS && valid.charLength <= MAX_BODY_CHARS)

  // Huge 500KB adversarial prompt must fail fast on length guard without regex backtracking
  const huge = 'Fix the bug.\n\n' + 'a'.repeat(500_000)
  const t0 = performance.now()
  const hugeRes = extractRepairFeatures(huge)
  const dt = performance.now() - t0
  assert.equal(hugeRes.ok, false)
  assert.equal(hugeRes.reason, 'body_too_long')
  assert.ok(dt < 20, `expected fast reject on huge input, took ${dt}ms`)
})

test('versioned model metadata resolver fixes gemini/mini bug and distinguishes nano < mini < base < 5.2', () => {
  const mk = id => ({ id, apiModel: id, catalogMatch: 'fallback' })
  const geminiPro = resolveRepairModelMeta(mk('gemini-3-pro-high'))
  const geminiFlash = resolveRepairModelMeta(mk('gemini-3-flash-high'))
  assert.equal(geminiPro.tier, 'flagship')
  assert.equal(geminiFlash.tier, 'pro')
  assert.ok(geminiPro.theta > geminiFlash.theta)
  assert.ok(geminiPro.baseUnitPrice > geminiFlash.baseUnitPrice)

  // Unknown custom gemini-pro variant must also avoid `mini` substring match
  const customGemini = resolveRepairModelMeta(mk('gemini-9-pro-custom'))
  assert.equal(customGemini.tier, 'flagship')

  const nano = resolveRepairModelMeta(mk('gpt-5-nano'))
  const mini = resolveRepairModelMeta(mk('gpt-5-mini'))
  const gpt5 = resolveRepairModelMeta(mk('gpt-5'))
  const gpt52 = resolveRepairModelMeta(mk('gpt-5-2-high'))
  assert.ok(nano.theta < mini.theta && mini.theta < gpt5.theta && gpt5.theta < gpt52.theta)
  assert.ok(nano.baseUnitPrice < mini.baseUnitPrice && mini.baseUnitPrice < gpt5.baseUnitPrice && gpt5.baseUnitPrice < gpt52.baseUnitPrice)

  // Duplicate indistinguishable fallback models must trigger identity_conflict
  const conflict = resolveCandidatePoolMeta([mk('mystery-fast-alpha'), mk('mystery-fast-beta')])
  assert.equal(conflict.ok, false)
  assert.equal(conflict.reason, 'identity_conflict')
  assert.equal(conflict.conflicts.length, 1)
})

test('strict IIA invariance: adding or removing an unchosen candidate never flips existing utilities or winner', () => {
  const bundle = loadRepairBundle()
  assert.equal(bundle.valid, true)
  const features = extractRepairFeatures(REALISTIC_ISSUE)

  const openai = modelsFor('openai')
  const luna = openai.find(m => m.id === 'gpt-6-luna')
  const terra = openai.find(m => m.id === 'gpt-6.1-terra')
  const astra = openai.find(m => m.id === 'gpt-6.2-astra')
  const claudeFable = modelsFor('claude').find(m => m.id === 'claude-fable-5-2')

  const poolAB = resolveCandidatePoolMeta([luna, terra])
  const poolABC = resolveCandidatePoolMeta([luna, terra, astra])
  const poolABCD = resolveCandidatePoolMeta([luna, terra, astra, claudeFable])
  assert.ok(poolAB.ok && poolABC.ok && poolABCD.ok)

  const sAB = scoreRepairCandidates({ bundle, features, poolMeta: poolAB, evidenceTier: 'zero_shot_prior' })
  const sABC = scoreRepairCandidates({ bundle, features, poolMeta: poolABC, evidenceTier: 'zero_shot_prior' })
  const sABCD = scoreRepairCandidates({ bundle, features, poolMeta: poolABCD, evidenceTier: 'zero_shot_prior' })

  // Exact utilityScore & pairwise gap invariance across pool expansions
  for (const id of [luna.id, terra.id]) {
    assert.equal(sAB.byId.get(id).utilityScore, sABC.byId.get(id).utilityScore)
    assert.equal(sAB.byId.get(id).utilityScore, sABCD.byId.get(id).utilityScore)
  }
  assert.equal(sAB.lambdaUsd, sABC.lambdaUsd)
  assert.equal(sAB.lambdaUsd, sABCD.lambdaUsd)
  const diffAB = sAB.byId.get(terra.id).utilityScore - sAB.byId.get(luna.id).utilityScore
  const diffABC = sABC.byId.get(terra.id).utilityScore - sABC.byId.get(luna.id).utilityScore
  assert.ok(Math.abs(diffAB - diffABC) < 1e-12)
})

test('paired_calibrated is opt-in only by default, and deterministic/order-invariant when opted in', () => {
  // Default active mode must NOT activate paired_calibrated after blind verification rejection
  const defActive = decide(REALISTIC_ISSUE, { availableModels: CLAUDE_POOL, profile: 'all', mode: 'active', preset: 'balanced' })
  assert.equal(defActive.policy.repairUtility?.applied ?? false, false)

  const vnext = { repairUtility: 'paired' }
  const r1 = decide(REALISTIC_ISSUE, { availableModels: CLAUDE_POOL, profile: 'all', mode: 'active', preset: 'balanced', vnext })
  const r2 = decide(REALISTIC_ISSUE, { availableModels: [...CLAUDE_POOL].reverse(), profile: 'all', mode: 'active', preset: 'balanced', vnext })
  const r3 = decide(REALISTIC_ISSUE, { availableModels: [CLAUDE_POOL[1], CLAUDE_POOL[2], CLAUDE_POOL[0]], profile: 'all', mode: 'active', preset: 'balanced', vnext })

  assert.equal(r1.policy.repairUtility.applied, true)
  assert.equal(r1.policy.repairUtility.evidenceTier, 'paired_calibrated')
  assert.equal(r1.policy.repair, undefined) // no double-counting with v3.3 quality gate
  assert.equal(r1.recommendation.model, r2.recommendation.model)
  assert.equal(r1.recommendation.model, r3.recommendation.model)
  assert.equal(r1.ranking[0].id, r1.recommendation.model)
  assert.equal(r1.policy.gate.after.model, r1.recommendation.model)
  assert.equal(r1.recommendation.score, r1.ranking[0].total)

  const exp = explainRoute(REALISTIC_ISSUE, { availableModels: CLAUDE_POOL, profile: 'all', mode: 'active', preset: 'balanced', vnext })
  assert.equal(exp.winner.model, r1.recommendation.model)
  assert.equal(exp.candidates[0].id, r1.recommendation.model)
  assert.equal(exp.candidates[0].repairUtility.applied, true)

  // Privacy: no raw issue text, file path, or symbol leaked into serialized report/explanation
  const serialized = JSON.stringify({ r1, exp })
  assert.doesNotMatch(serialized, /QuerySet|compiler\.py|expected_orders/)
})

test('currency scale invariance produces zero drift while same-model repricing scales linearly (k^1)', () => {
  const bundle = loadRepairBundle()
  const features = extractRepairFeatures(REALISTIC_ISSUE)
  const openai = modelsFor('openai')
  const pool = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-astra'].map(id => openai.find(m => m.id === id))
  const meta = resolveCandidatePoolMeta(pool)

  // Pure currency scale 0.5x and 5x must keep exact identical winner & cost-adjusted utility ratio
  const r1 = decide(REALISTIC_ISSUE, { availableModels: pool.map(m => m.id), mode: 'active', preset: 'balanced', vnext: { zeroShotRepair: true, currencyScale: 1 } })
  const r05 = decide(REALISTIC_ISSUE, { availableModels: pool.map(m => m.id), mode: 'active', preset: 'balanced', vnext: { zeroShotRepair: true, currencyScale: 0.5 } })
  const r5 = decide(REALISTIC_ISSUE, { availableModels: pool.map(m => m.id), mode: 'active', preset: 'balanced', vnext: { zeroShotRepair: true, currencyScale: 5 } })
  assert.equal(r1.policy.repairUtility.evidenceTier, 'zero_shot_prior')
  assert.equal(r1.recommendation.model, r05.recommendation.model)
  assert.equal(r1.recommendation.model, r5.recommendation.model)

  // Same-model 0.5x repricing override must cut that model's expected cost by 0.5 (k^1), NOT 0.5^(1/3)
  const baseScores = scoreRepairCandidates({ bundle, features, poolMeta: meta, evidenceTier: 'zero_shot_prior' })
  const metaHalf = resolveCandidatePoolMeta(pool, { repricingOverrides: { 'gpt-6.2-astra': { repricingFactor: 0.5 } } })
  const halfScores = scoreRepairCandidates({ bundle, features, poolMeta: metaHalf, evidenceTier: 'zero_shot_prior' })
  const ratio = halfScores.byId.get('gpt-6.2-astra').expectedRepairCostUsd / baseScores.byId.get('gpt-6.2-astra').expectedRepairCostUsd
  assert.ok(Math.abs(ratio - 0.5) < 1e-4, `expected linear 0.5 repricing ratio, got ${ratio}`)
})

test('corrupt or tampered bundle fails closed to unavailable without crashing', () => {
  const valid = loadRepairBundle()
  assert.equal(valid.valid, true)

  const tampered = structuredClone(valid)
  delete tampered.valid
  tampered.sharedBase.gainBeta[0] += 0.01
  const res = validateRepairBundle(tampered)
  assert.equal(res.valid, false)
  assert.equal(res.reason, 'content_sha256_mismatch')

  const badTau = structuredClone(valid)
  delete badTau.valid
  badTau.sharedBase.fixedTau = 0.5
  assert.equal(validateRepairBundle(badTau).valid, false)

  const out = applyRepairUtility({
    mode: 'active', preset: 'balanced', pinned: false,
    profile: { taskType: { value: 'code' }, effort: { value: 'high' }, stakes: 'low', hold: false, needsLongContext: false, requirements: { modalities: [], tools: [], maxEstimatedUsd: null } },
    prompt: REALISTIC_ISSUE, context: null,
    ranking: [{ id: 'a' }, { id: 'b' }], modelList: [{ id: 'a' }, { id: 'b' }],
    simulation: null, states: null, vnext: {}, bundleOverride: tampered,
  })
  assert.equal(out.applied, false)
  assert.equal(out.evidenceTier, 'unavailable')
  assert.equal(out.reason, 'bundle_unavailable')
})

test('warmed repair-utility inference latency meets p99 <= 1ms gate', () => {
  const bundle = loadRepairBundle()
  const pool = CLAUDE_POOL.map(id => ({ id, apiModel: id, catalogMatch: 'fallback' }))
  const pairedProfile = bundle.pairedProfiles[0]
  const poolMeta = resolveCandidatePoolMeta(pool, { pairedIds: Object.keys(pairedProfile.residuals) })
  assert.ok(bundle.valid && poolMeta.ok)

  // Warmup 1,000 iterations
  for (let i = 0; i < 1000; i++) {
    const f = extractRepairFeatures(REALISTIC_ISSUE)
    scoreRepairCandidates({ bundle, features: f, poolMeta, evidenceTier: 'paired_calibrated', pairedProfile })
  }

  // Benchmark 5,000 iterations
  const samples = new Array(5000)
  for (let i = 0; i < samples.length; i++) {
    const t0 = performance.now()
    const f = extractRepairFeatures(REALISTIC_ISSUE)
    scoreRepairCandidates({ bundle, features: f, poolMeta, evidenceTier: 'paired_calibrated', pairedProfile })
    samples[i] = performance.now() - t0
  }
  samples.sort((a, b) => a - b)
  const p50 = samples[Math.floor(samples.length * 0.50)]
  const p99 = samples[Math.floor(samples.length * 0.99)]
  console.log(`repair-utility inference latency: p50=${p50.toFixed(4)}ms, p99=${p99.toFixed(4)}ms`)
  assert.ok(p99 <= 1.0, `Expected p99 <= 1.0ms, got ${p99.toFixed(4)}ms`)
})
