import test from 'node:test'
import assert from 'node:assert/strict'
import { decide, routeWithLock, SessionLockStore } from '../router.mjs'
import { replay, summary } from '../eval/evaluate.mjs'
import { caseInput, loadCases } from '../eval/fixtures.mjs'

const CLAUDE_POOL = ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-5']
const GPT_POOL = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-astra']
const LONG_REPAIR = 'Fix the bug in this repository and keep existing tests passing.\n\n' +
  'In src/parser/tokenizer.py, nested brackets inside multiline template strings cause `parse_expression()` ' +
  'to lose track of the delimiter stack and raise SyntaxError when encountering escaped quotes. ' +
  'Reproduced when parsing `foo(bar("a\\"b"), [1, 2])` across multiple lines in src/parser/ast.py.'

test('synthetic 98/98 benchmark maintains 0 violations, 0 missed, 0 new under, and off/shadow exact parity', () => {
  const { results, regressions } = replay({ check: true })
  const current = summary(results, 'current')
  assert.equal(current.count, 98)
  assert.equal(current.typeCorrect, 98)
  assert.equal(current.violation, 0)
  assert.equal(current.missed, 0)
  assert.equal(current.under, 0)
  assert.deepEqual(regressions, [])

  const { cases } = loadCases()
  for (const row of cases) {
    const { prompt, options } = caseInput(row)
    const off = decide(prompt, { ...options, mode: 'off' })
    const shadow = decide(prompt, { ...options, mode: 'shadow' })
    const active = decide(prompt, { ...options, mode: 'active' })
    assert.deepEqual(shadow.recommendation, off.recommendation, `shadow diverged from off on ${row.id}`)
    assert.equal(off.policy.repairUtility, undefined, `off must never activate repairUtility on ${row.id}`)
    if (active.profile.taskType.value !== 'code') {
      assert.equal(active.policy.repairUtility?.applied ?? false, false, `non-code task ${row.id} triggered repairUtility`)
    }
  }
})

test('non-repair code tasks, explicit presets, off/shadow, and zero-shot default opt-out never activate repairUtility', () => {
  const nonRepair = [
    'Implement a new feature in src/auth/session.py to support rotating refresh tokens with configurable TTL, ' +
      'audit logging, and sliding expiration windows across distributed Redis clusters.',
    'Refactor src/parser/tokenizer.py to split lexer state management into modular helper classes without changing behavior. ' +
      'Make sure all existing unit tests and benchmarks stay identical.',
    'Review the patch for the crash in src/parser/tokenizer.py where nested brackets cause SyntaxError. ' +
      'Do not fix or modify the code; only audit edge cases and comment on maintainability.',
    'Fix typo in comment inside src/parser/tokenizer.py without changing any logic or behavior. ' +
      'Update spelling in the docstring for parse_expression() and normalize formatting across the module.',
  ]
  for (const prompt of nonRepair) {
    const r = decide(prompt, { availableModels: CLAUDE_POOL, profile: 'all', mode: 'active', preset: 'balanced' })
    assert.equal(r.policy.repairUtility?.applied ?? false, false, `should not activate on non-repair: ${prompt.slice(0, 40)}`)
  }

  for (const preset of ['quality', 'budget', 'speed']) {
    const r = decide(LONG_REPAIR, { availableModels: CLAUDE_POOL, profile: 'all', mode: 'active', preset })
    assert.equal(r.policy.repairUtility?.applied ?? false, false, `preset ${preset} must not trigger repairUtility`)
  }

  // off and shadow never alter executable recommendation
  const off = decide(LONG_REPAIR, { availableModels: CLAUDE_POOL, profile: 'all', mode: 'off', preset: 'balanced' })
  const shadow = decide(LONG_REPAIR, { availableModels: CLAUDE_POOL, profile: 'all', mode: 'shadow', preset: 'balanced' })
  assert.deepEqual(shadow.recommendation, off.recommendation)
  assert.equal(off.policy.repairUtility, undefined)

  // Unverified cross-family pool (GPT-6) must NOT activate zero_shot_prior by default unless explicitly opted in
  const gptDefault = decide(LONG_REPAIR, { availableModels: GPT_POOL, mode: 'active', preset: 'balanced' })
  assert.equal(gptDefault.policy.repairUtility?.applied ?? false, false)
  const gptOptIn = decide(LONG_REPAIR, { availableModels: GPT_POOL, mode: 'active', preset: 'balanced', vnext: { zeroShotRepair: true } })
  assert.equal(gptOptIn.policy.repairUtility?.applied, true)
  assert.equal(gptOptIn.policy.repairUtility.evidenceTier, 'zero_shot_prior')
})

test('session lock, hard budget, tools, stakes, HOLD, and image modality constraints are never bypassed', () => {
  // 1. Session pin protection
  const store = new SessionLockStore()
  const opts = { availableModels: CLAUDE_POOL, profile: 'all', mode: 'active', preset: 'balanced', sessionId: 'lock-repair-test' }
  const first = routeWithLock('What is a B-tree?', opts, store)
  const second = routeWithLock(LONG_REPAIR, opts, store)
  assert.equal(second.recommendation.model, first.recommendation.model)
  assert.equal(second.lock.locked, true)
  assert.equal(second.policy.repairUtility?.applied ?? false, false)

  // 2. Hard budget protection
  const budgetRes = decide(LONG_REPAIR, {
    availableModels: CLAUDE_POOL, profile: 'all', mode: 'active', preset: 'balanced',
    context: { inputTokens: 1000, expectedOutputTokens: 1000, budget: { maxEstimatedUsd: 0.005 } },
  })
  assert.equal(budgetRes.policy.repairUtility?.applied ?? false, false)

  // 3. Explicit tool requirement protection
  const toolRes = decide(LONG_REPAIR, {
    availableModels: CLAUDE_POOL, profile: 'all', mode: 'active', preset: 'balanced',
    context: { requiredTools: ['custom-sandbox-tool'] },
  })
  assert.equal(toolRes.recommendation, null)

  // 4. High failure impact / stakes protection
  const highImpact = decide(LONG_REPAIR, {
    availableModels: CLAUDE_POOL, profile: 'all', mode: 'active', preset: 'balanced',
    context: { failureImpact: 'high' },
  })
  assert.equal(highImpact.recommendation.effort, 'max')
  assert.equal(highImpact.policy.repairUtility?.applied ?? false, false)

  // 5. Image markdown syntax remains protected by default, and unblocks ONLY when trusted host declares text-only + opt-in
  const withImgSyntax = LONG_REPAIR + '\n\nScreenshot: ![diagram](https://example.com/plot.png)'
  const imgProtected = decide(withImgSyntax, { availableModels: CLAUDE_POOL, profile: 'all', mode: 'active', preset: 'balanced', vnext: { repairUtility: 'paired' } })
  assert.equal(imgProtected.policy.repairUtility?.applied ?? false, false)
  const hostTextOnly = decide(withImgSyntax, {
    availableModels: CLAUDE_POOL, profile: 'all', mode: 'active', preset: 'balanced',
    context: { inputTypes: ['text'] },
    vnext: { repairUtility: 'paired' },
  })
  assert.equal(hostTextOnly.policy.repairUtility?.applied, true)

  // 6. Real image requirement stays protected and never bypassed
  const realImage = decide(withImgSyntax, {
    availableModels: CLAUDE_POOL, profile: 'all', mode: 'active', preset: 'balanced',
    context: { inputTypes: ['text', 'image'] },
    vnext: { repairUtility: 'paired' },
  })
  assert.equal(realImage.policy.repairUtility?.applied ?? false, false)

  // 7. Mismatched executor disqualifies paired_calibrated even when opted in
  const wrongExec = decide(LONG_REPAIR, {
    availableModels: CLAUDE_POOL, profile: 'all', mode: 'active', preset: 'balanced',
    vnext: { repairUtility: 'paired', repairExecutor: 'other-agent@9.9.9' },
  })
  assert.equal(wrongExec.policy.repairUtility?.applied ?? false, false)
})
