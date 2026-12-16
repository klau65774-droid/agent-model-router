import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { decide, explainRoute, modelsFor, routeWithLock, SessionLockStore } from '../router.mjs'
import { buildCalibration, evaluateCostCalibration } from '../lib/calibration.mjs'
import {
  forecastAgenticSessionCost,
  loadSessionCostBundle,
  normalCdf,
  summarizeBudgetGuard,
  validateSessionCostBundle,
} from '../lib/session-cost.mjs'

const PREFIX = 'Fix the bug in this repository and keep existing tests passing.\n\n'
const SHORT_REPAIR = PREFIX +
  'In src/auth/token.py, `verify_jwt()` accepts expired tokens when clock skew is negative. ' +
  'Please fix the comparison in src/auth/token.py and keep existing auth tests passing.'

const LONG_VAGUE_REPAIR = PREFIX + [
  'After upgrading our asynchronous query pipeline, intermittent race conditions appear across multiple worker pools.',
  'Under concurrent load, stale state propagates between background workers and causes inconsistent serialization output,',
  'sometimes triggering deadlocks during shutdown or dropping pending retries without raising an explicit error.',
  'Users report that the failure only reproduces after several dozen sequential requests involving nested transactions,',
  'custom middleware wrappers, and mixed sync/async handlers across the application lifecycle.',
  'Please investigate the root cause across the codebase, identify all interacting subsystems, fix the concurrency bug,',
  'and make sure all edge cases, retry semantics, and existing regression suites continue to pass cleanly.',
].join(' ') + '\n' + 'const x = { a: [1, 2, 3], b: (y) => y?.z ?? 0 };\n'.repeat(12)

const CLAUDE_POOL = ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-5']
const OPENAI_POOL = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-astra']

test('normalCdf matches standard Gaussian quantiles accurately and handles extremes', () => {
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-7)
  assert.ok(Math.abs(normalCdf(1.2815515655446004) - 0.9) < 1e-6)
  assert.ok(Math.abs(normalCdf(-1.2815515655446004) - 0.1) < 1e-6)
  assert.ok(Math.abs(normalCdf(1.959963984540054) - 0.975) < 1e-6)
  assert.equal(normalCdf(-12), 0)
  assert.equal(normalCdf(12), 1)
  assert.equal(normalCdf(Infinity), 1)
  assert.equal(normalCdf(-Infinity), 0)
})

test('session-cost bundle validation fails closed on tampering or schema drift', () => {
  const valid = loadSessionCostBundle()
  assert.equal(valid.valid, true)

  const tampered = structuredClone(valid)
  delete tampered.valid
  tampered.shapeModel.costGamma[0] += 0.05
  assert.equal(validateSessionCostBundle(tampered).valid, false)
  assert.equal(validateSessionCostBundle(tampered).reason, 'content_sha256_mismatch')

  const badTau = structuredClone(valid)
  delete badTau.valid
  badTau.shapeModel.fixedTau = 0.5
  assert.equal(validateSessionCostBundle(badTau).valid, false)

  const res = forecastAgenticSessionCost({
    profile: { taskType: { value: 'code' }, effort: { value: 'high' } },
    prompt: LONG_VAGUE_REPAIR,
    context: null,
    ranking: [{ id: 'gpt-6-luna', tier: 'lite' }],
    modelList: modelsFor('openai'),
    limits: { maxSessionCostUsd: 0.5 },
    bundleOverride: tampered,
  })
  assert.equal(res.status, 'unavailable')
})

test('3-tier cost calibration ladder and Empirical-Bayes convergence on measured feedback logs', () => {
  // 1. Paired Dev prior for Claude 4.5 without feedback
  const paired = decide(LONG_VAGUE_REPAIR, {
    availableModels: CLAUDE_POOL, profile: 'all', mode: 'active', preset: 'balanced',
    vnext: { maxSessionCostUsd: 0.50 },
  })
  const bgPaired = paired.vnext.budgetGuard
  assert.equal(bgPaired.status, 'active')
  assert.equal(bgPaired.calibrationTier, 'paired_prior')
  assert.equal(bgPaired.advisoryOnly, true)
  assert.ok(bgPaired.predictedP50Usd > 0 && bgPaired.predictedMeanUsd >= bgPaired.predictedP50Usd)
  assert.ok(bgPaired.predictedP90Usd > bgPaired.predictedP50Usd)
  assert.ok(bgPaired.overrunProbability >= 0 && bgPaired.overrunProbability <= 1)

  // Long vague prompt should have higher promptCostMultiplier than concise path-bearing prompt
  const shortRes = decide(SHORT_REPAIR, {
    availableModels: CLAUDE_POOL, profile: 'all', mode: 'active', preset: 'balanced',
    vnext: { maxSessionCostUsd: 0.50 },
  })
  assert.ok(bgPaired.promptCostMultiplier > shortRes.vnext.budgetGuard.promptCostMultiplier)

  // 2. Uncalibrated cross-family prior on GPT-6 pool before feedback
  const uncal = decide(LONG_VAGUE_REPAIR, {
    availableModels: OPENAI_POOL, mode: 'active', preset: 'balanced',
    vnext: { maxSessionCostUsd: 0.50 },
  })
  assert.equal(uncal.vnext.budgetGuard.calibrationTier, 'uncalibrated_prior')
  assert.equal(uncal.vnext.budgetGuard.feedbackSamples, 0)

  // 3. Build synthetic measured costUsd feedback log (including unknown outcome + ignored shadow/estimated/zero records)
  const routes = new Map()
  const feedback = new Map()
  const targetModel = uncal.recommendation.model
  for (let i = 0; i < 15; i++) {
    const id = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`
    routes.set(id, { routeId: id, mode: 'recommendation', taskType: 'code', recommendation: { model: targetModel } })
    feedback.set(id, {
      execution: {
        actualModel: targetModel,
        outcome: { status: i < 12 ? 'success' : 'unknown' },
        metrics: { costUsd: { kind: 'measured', value: 0.08 + (i % 3) * 0.02 } },
      },
    })
  }
  // Shadow, estimated-only, and zero-cost records MUST be ignored by costBuckets
  routes.set('s1', { routeId: 's1', mode: 'shadow', taskType: 'code', recommendation: { model: targetModel } })
  feedback.set('s1', { execution: { actualModel: targetModel, outcome: { status: 'success' }, metrics: { costUsd: { kind: 'measured', value: 99 } } } })
  routes.set('e1', { routeId: 'e1', mode: 'recommendation', taskType: 'code', recommendation: { model: targetModel } })
  feedback.set('e1', { execution: { actualModel: targetModel, outcome: { status: 'success' }, metrics: { costUsd: { kind: 'estimated', value: 99 } } } })
  routes.set('z1', { routeId: 'z1', mode: 'recommendation', taskType: 'code', recommendation: { model: targetModel } })
  feedback.set('z1', { execution: { actualModel: targetModel, outcome: { status: 'success' }, metrics: { costUsd: { kind: 'measured', value: 0 } } } })

  const cal = buildCalibration({ routes, feedback })
  assert.equal(cal.totalCostExecutions, 15)
  assert.equal(cal.totalKnownExecutions, 14) // 12 loop successes + e1 + z1 (shadow s1 and 3 unknowns excluded)

  const eb = evaluateCostCalibration(cal, 'code', targetModel, { priorLogMean: Math.log(1.0), priorLogStd: 0.6 })
  assert.equal(eb.calibrated, true)
  assert.equal(eb.samples, 15)
  assert.ok(Math.exp(eb.logMean) < 0.25, `Expected posterior median to shrink toward ~$0.10, got ${Math.exp(eb.logMean)}`)

  const calRes = decide(LONG_VAGUE_REPAIR, {
    availableModels: OPENAI_POOL, mode: 'active', preset: 'balanced', calibration: cal,
    vnext: { maxSessionCostUsd: 0.50 },
  })
  assert.equal(calRes.vnext.budgetGuard.calibrationTier, 'feedback_calibrated')
  assert.equal(calRes.vnext.budgetGuard.feedbackSamples, 15)
  assert.ok(calRes.vnext.budgetGuard.predictedP50Usd < uncal.vnext.budgetGuard.predictedP50Usd)

  // Overrun probability must be strictly monotone non-increasing in budget limit
  const lowCap = decide(LONG_VAGUE_REPAIR, { availableModels: OPENAI_POOL, mode: 'active', calibration: cal, vnext: { maxSessionCostUsd: 0.05 } })
  const midCap = decide(LONG_VAGUE_REPAIR, { availableModels: OPENAI_POOL, mode: 'active', calibration: cal, vnext: { maxSessionCostUsd: 0.15 } })
  const hiCap = decide(LONG_VAGUE_REPAIR, { availableModels: OPENAI_POOL, mode: 'active', calibration: cal, vnext: { maxSessionCostUsd: 2.00 } })
  assert.ok(lowCap.vnext.budgetGuard.overrunProbability > midCap.vnext.budgetGuard.overrunProbability)
  assert.ok(midCap.vnext.budgetGuard.overrunProbability > hiCap.vnext.budgetGuard.overrunProbability)
})

test('session-cost forecast is strictly advisory by default, preserves privacy, and honors safety/locks when budgetCostGuard is opted in', () => {
  const withForecast = decide(LONG_VAGUE_REPAIR, { availableModels: OPENAI_POOL, mode: 'active', preset: 'balanced' })
  const withoutForecast = decide(LONG_VAGUE_REPAIR, { availableModels: OPENAI_POOL, mode: 'active', preset: 'balanced', vnext: { sessionCostForecast: false } })
  assert.deepEqual(withForecast.recommendation, withoutForecast.recommendation)
  assert.deepEqual(withForecast.ranking, withoutForecast.ranking)
  assert.equal(withoutForecast.vnext.budgetGuard, undefined)
  assert.equal(withForecast.vnext.budgetGuard.advisoryOnly, true)

  // Non-repair or short prompts must not attach budgetGuard
  const nonRepair = decide('Implement a new OAuth2 provider module with PKCE flow and refresh token storage in Redis for our API.', {
    availableModels: OPENAI_POOL, mode: 'active',
  })
  assert.equal(nonRepair.vnext.budgetGuard, undefined)
  const tooShort = decide('Fix bug in parser.js', { availableModels: OPENAI_POOL, mode: 'active' })
  assert.equal(tooShort.vnext.budgetGuard, undefined)

  // Privacy: secret canary tokens in prompt must never appear in budgetGuard or explainRoute
  const canary = 'SECRET_BUDGET_CANARY_8842'
  const privatePrompt = LONG_VAGUE_REPAIR + '\n// ' + canary + ' C:\\Users\\private\\secret.py'
  const privRep = decide(privatePrompt, { availableModels: OPENAI_POOL, mode: 'active' })
  const privExp = explainRoute(privatePrompt, { availableModels: OPENAI_POOL, mode: 'active' })
  assert.doesNotMatch(JSON.stringify({ bg: privRep.vnext.budgetGuard, exp: privExp.vnext.budgetGuard }), new RegExp(canary + '|secret\\.py', 'i'))

  // Currency scale invariance: scaling currencyScale & maxSessionCostUsd by 7x preserves exact overrunProbability
  const usd = decide(LONG_VAGUE_REPAIR, { availableModels: OPENAI_POOL, mode: 'active', vnext: { maxSessionCostUsd: 0.40, currencyScale: 1 } })
  const cny = decide(LONG_VAGUE_REPAIR, { availableModels: OPENAI_POOL, mode: 'active', vnext: { maxSessionCostUsd: 2.80, currencyScale: 7 } })
  assert.ok(Math.abs(usd.vnext.budgetGuard.overrunProbability - cny.vnext.budgetGuard.overrunProbability) < 1e-3)
  assert.ok(Math.abs(cny.vnext.budgetGuard.predictedP50Usd / usd.vnext.budgetGuard.predictedP50Usd - 7) < 0.05)

  // Opt-in budgetCostGuard updates pressure.cost but NEVER overrides high-stakes safetyFloor or session pins
  const guardedHigh = decide(LONG_VAGUE_REPAIR, {
    availableModels: OPENAI_POOL, mode: 'active',
    context: { failureImpact: 'high' },
    vnext: { budgetCostGuard: true, maxSessionCostUsd: 0.05 },
  })
  assert.equal(guardedHigh.recommendation.effort, 'max')
  assert.equal(guardedHigh.recommendation.tier, 'flagship')
  assert.equal(guardedHigh.vnext.budgetGuard.advisoryOnly, false)

  const store = new SessionLockStore()
  const pinOpts = { availableModels: OPENAI_POOL, mode: 'active', sessionId: 'cost-guard-pin', vnext: { budgetCostGuard: true, maxSessionCostUsd: 0.05 } }
  const first = routeWithLock('What is a binary heap?', pinOpts, store)
  const second = routeWithLock(LONG_VAGUE_REPAIR, pinOpts, store)
  assert.equal(second.recommendation.model, first.recommendation.model)
  assert.equal(second.lock.locked, true)
})

test('warmed session-cost forecast latency meets p99 <= 1ms budget', () => {
  const models = modelsFor('openai')
  const ranking = models.map(m => ({ id: m.id, tier: m.tier }))
  const args = {
    profile: { taskType: { value: 'code' }, effort: { value: 'high' } },
    prompt: LONG_VAGUE_REPAIR,
    context: null,
    ranking,
    modelList: models,
    limits: { maxSessionCostUsd: 0.50 },
  }
  for (let i = 0; i < 1000; i++) {
    const fc = forecastAgenticSessionCost(args)
    summarizeBudgetGuard(fc, ranking)
  }
  const samples = new Array(5000)
  for (let i = 0; i < samples.length; i++) {
    const t0 = performance.now()
    const fc = forecastAgenticSessionCost(args)
    summarizeBudgetGuard(fc, ranking)
    samples[i] = performance.now() - t0
  }
  samples.sort((a, b) => a - b)
  const p50 = samples[Math.floor(samples.length * 0.50)]
  const p99 = samples[Math.floor(samples.length * 0.99)]
  console.log(`session-cost forecast latency: p50=${p50.toFixed(4)}ms, p99=${p99.toFixed(4)}ms`)
  assert.ok(p99 <= 1.0, `Expected p99 <= 1.0ms, got ${p99.toFixed(4)}ms`)
})
