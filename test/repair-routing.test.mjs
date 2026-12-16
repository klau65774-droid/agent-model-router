import test from 'node:test'
import assert from 'node:assert/strict'
import { decide, explainRoute, modelsFor, routeWithLock, SessionLockStore } from '../router.mjs'

const pool = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-astra']
const options = { mode: 'active', availableModels: pool }
const bug = 'Fix the parser bug. An empty field causes a crash.'
const reproduced = bug + ' Steps to reproduce: pass an empty row.'

test('repair quality follows independent signals, with no change to effort or legacy decisions', () => {
  for (const [text, risk, tier] of [
    [bug, 'medium', 'pro'], ['修复解析器在空行时崩溃的问题。', 'medium', 'pro'],
    ['修复解析器输出错误的问题。', 'medium', 'pro'], ['修复代码中文件读写的锁竞争问题。', 'high', 'flagship'],
    ['Please implement a fix for the bug that throws IndexError.', 'medium', 'pro'],
    ['Fix the bug in the validator that allows invalid emails.', 'medium', 'pro'],
    [reproduced, 'high', 'flagship'], ['修复数据库接口的并发竞态。', 'high', 'flagship'],
  ]) {
    const off = decide(text, { ...options, mode: 'off' })
    const active = decide(text, options)
    const shadow = decide(text, { ...options, mode: 'shadow' })
    assert.equal(off.recommendation.tier, 'lite')
    assert.equal(off.policy.repair, undefined)
    assert.deepEqual(shadow.recommendation, off.recommendation)
    assert.equal(shadow.vnext.projectedWinner, active.recommendation.model)
    assert.equal(active.recommendation.tier, tier)
    assert.equal(active.recommendation.effort, off.recommendation.effort)
    assert.equal(active.policy.repair.risk, risk)
    assert.equal(active.policy.gate.after.model, active.ranking[0].id)
    assert.equal(active.ranking[0].total, active.recommendation.score)
    assert.ok(active.ranking[0].repairQuality.eligible)
    assert.equal(active.ranking.at(-1).repairQuality.eligible, false)
  }
})

test('no repair gate for minor, vague, quoted, negated, review or non-repair tasks and explicit presets', () => {
  for (const text of [
    'Fix the bug.', 'Fix parser typo. Error was misspelled.', 'Review the patch for the crash in the parser.',
    'Fix parser formatting without changing behavior. It contains an error label.',
    'Implement a parser that throws on empty input.', 'Review code. Do not fix the parser crash.',
    'Review code. "Fix the parser crash."', '修复函数注释中的拼写问题。输出错误码。',
    'Review the fix for the parser crash.', 'Review the parser. No need to fix the crash.',
    'Fix the test name for a regression in the parser.',
    'Do not fix the parser crash. Review code.', 'Explain how to fix the parser crash.',
    'Review the code. Fix for the parser crash is already available.',
    'Fix the parser bug. No crashes. No exceptions.', 'Fix the parser bug. Material: a crash',
    'Fix the parser bug.\n```js\nthrow new Error()\n```', '请审查解析器崩溃问题的修复补丁。',
    '不要修复解析器崩溃。仅审查代码。', '讲解如何修复解析器的崩溃。',
  ]) assert.equal(decide(text, options).vnext.repair, undefined, text)
  for (const preset of ['quality', 'speed', 'budget']) {
    assert.equal(decide(reproduced, { ...options, preset }).vnext.repair, undefined)
  }
  const host = decide(reproduced, { ...options, context: { goal: 'Review the code.' } })
  assert.equal(host.vnext.repair, undefined)
})

test('uses feasible quality only, leaves adequate winners alone and respects budget, impact and tools', () => {
  const viable = decide(bug, { ...options, availableModels: pool.slice(1) })
  assert.equal(viable.recommendation.tier, 'pro')
  assert.equal(viable.vnext.repair, undefined)
  const context = { inputTokens: 1000, expectedOutputTokens: 1000 }
  const costs = decide(reproduced, { ...options, context }).ranking.map(m => m.estimatedCostUsd.value)
  const capped = decide(reproduced, { ...options, context: { ...context, budget: { maxEstimatedUsd: Math.min(...costs) } } })
  assert.equal(capped.ranking.length, 1)
  assert.equal(capped.recommendation.tier, 'lite')
  assert.equal(decide(bug, { ...options, context: { requiredTools: ['isolated-runner'] } }).recommendation, null)
  const critical = decide(bug, { ...options, context: { failureImpact: 'high' } })
  assert.equal(critical.recommendation.effort, 'max')
  assert.equal(critical.policy.gate.preferredTier, 'flagship')
  assert.equal(critical.recommendation.tier, 'flagship')
})

test('calibration can rescue the cheaper model or disqualify a weak intermediate choice', () => {
  function calibrated(successes) {
    const buckets = new Map(pool.map((id, i) => ['code::' + id, { samples: 500, successes: successes[i] }]))
    return decide(bug, { ...options, calibration: { buckets } })
  }
  assert.equal(calibrated([500, 0, 0]).recommendation.tier, 'lite')
  assert.equal(calibrated([0, 0, 500]).recommendation.tier, 'flagship')
})

test('quality priority survives session penalties, stays explainable and never overrides a session pin', () => {
  const text = reproduced + ' Private marker: redactedExample.'
  const config = { ...options, vnext: { maxTtftMs: 0, maxSessionLatencyMs: 0, maxSessionCostUsd: 0, maxPhysicsPenalty: 10 } }
  const explanation = explainRoute(text, config)
  assert.equal(explanation.winner.model, explanation.candidates[0].id)
  assert.ok(explanation.candidates[0].repairQuality.eligible)
  assert.ok(explanation.candidates[0].physics.physicsPenalty > 0)
  assert.doesNotMatch(JSON.stringify(explanation), /redactedExample/)
  const store = new SessionLockStore()
  const session = { ...options, sessionId: 'paired-repair' }
  const initial = routeWithLock('Review code.', session, store)
  const later = routeWithLock(reproduced, session, store)
  assert.equal(later.recommendation.model, initial.recommendation.model)
  assert.equal(later.vnext.repair, undefined)
})

test('quality is relative to model capabilities and preserves same-tier health switches', () => {
  const models = modelsFor('all').filter(m => pool.includes(m.id)).map(m => ({ ...m, id: 'fixture-' + m.tier }))
  const pro = models.find(m => m.tier === 'pro')
  models.push({ ...pro, id: 'fixture-spare' })
  const guard = { now: 3, events: [1, 2].map(time => ({ time, errorCode: '429', model: pro.id, provider: 'custom' })) }
  const result = decide(bug, { mode: 'active', models, guard })
  assert.equal(result.vnext.healthSwitch.from, pro.id)
  assert.equal(result.recommendation.model, 'fixture-spare')
  assert.equal(result.policy.gate.after.model, 'fixture-spare')
})
