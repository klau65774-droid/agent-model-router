import assert from 'node:assert/strict'
import test from 'node:test'
import { gradePairs } from '../eval/paired-grade.mjs'

function fixture(n = 1) {
  const tasks = Array.from({ length: n }, (_, i) => ({
    id: 'private-task-' + i, taskHash: i.toString(16).padStart(64, '0'),
    auto: { model: 'small', effort: 'low' }, fixed: { model: 'large', effort: 'high' },
    failToPass: 1, passToPass: 2, environmentHash: 'd'.repeat(64),
  }))
  const plan = { schemaVersion: 1, planHash: 'a'.repeat(64), tasks }
  const attempts = tasks.flatMap(({ id, taskHash, auto, fixed }) =>
    Object.entries({ auto, fixed }).map(([arm, { model, effort }]) => ({
      id, taskHash, arm, planHash: plan.planHash, attempt: 1,
      actualModel: model, actualEffort: effort, actualEnvironmentHash: 'd'.repeat(64), status: 'completed',
      tests: {
        failToPass: { passed: 1, failed: 0, skipped: 0 },
        passToPass: { passed: 2, failed: 0, skipped: 0 },
      },
    })))
  return { plan, attempts }
}

function incomplete(run, status) {
  run.status = status
  delete run.tests
}

test('first attempt only, shared regression denominator and four paired outcomes', () => {
  const { plan, attempts } = fixture(5)
  const retry = structuredClone(attempts[2])
  retry.attempt = 2
  attempts[2].tests.passToPass = { passed: 1, failed: 1, skipped: 0 }
  attempts[5].tests.failToPass = { passed: 0, failed: 1, skipped: 0 }
  incomplete(attempts[6], 'no_patch')
  attempts[7].tests.passToPass = { passed: 1, failed: 1, skipped: 0 }
  attempts[8].tests.failToPass = { passed: 0, failed: 0, skipped: 1 }
  attempts.unshift(retry)
  const result = gradePairs(plan, attempts)
  assert.deepEqual(result, gradePairs(plan, [...attempts].reverse()))
  assert.deepEqual(result, {
    total: 5, paired: 5, coverage: 1, excluded: 0, regressionPaired: 4,
    wins: 1, losses: 2, bothResolved: 1, neitherResolved: 1, delta: -0.2,
    auto: {
      resolved: 2, successRate: 0.4, regressions: 1, regressionRate: 0.25,
      retries: 1, noPatch: 1, skipped: 1, missing: 0, infraErrors: 0, noRecommendation: 0,
    },
    fixed: {
      resolved: 3, successRate: 0.6, regressions: 0, regressionRate: 0,
      retries: 0, noPatch: 0, skipped: 0, missing: 0, infraErrors: 0, noRecommendation: 0,
    },
  })
})

test('missing first attempts, infra errors and unavailable recommendations exclude both arms', () => {
  const { plan, attempts } = fixture(4)
  attempts[0].attempt = 2
  incomplete(attempts[3], 'infra_error')
  plan.tasks[2].auto = null
  assert.throws(() => gradePairs(plan, attempts), /model or effort/)
  attempts.splice(4, 1)
  attempts.at(-1).tests.passToPass = { passed: 1, failed: 0, skipped: 1 }
  const result = gradePairs(plan, attempts)
  assert.equal(result.coverage, 0.25)
  assert.equal(result.excluded, 3)
  assert.equal(result.auto.missing, 1)
  assert.equal(result.auto.noRecommendation, 1)
  assert.equal(result.auto.retries, 1)
  assert.equal(result.fixed.infraErrors, 1)
  assert.equal(result.auto.resolved, 1)
  assert.equal(result.fixed.resolved, 0)
  assert.equal(result.delta, 1)
  assert.equal(result.regressionPaired, 0)
  assert.equal(result.auto.regressionRate, null)
  assert.equal(result.fixed.regressionRate, null)
  assert.doesNotMatch(JSON.stringify(result), /private-task|small|large/)
})

test('null rates when denominators are empty', () => {
  const { plan } = fixture()
  const result = gradePairs(plan, [])
  assert.equal(result.coverage, 0)
  assert.equal(result.delta, null)
  assert.equal(result.auto.successRate, null)
  assert.equal(result.fixed.successRate, null)
  assert.equal(gradePairs(fixture(0).plan, []).coverage, null)
})

test('rejects duplicate attempts, mismatches and malformed retries without echoing input', () => {
  const { plan, attempts } = fixture()
  const [run] = attempts
  assert.throws(() => gradePairs(plan, [...attempts, run]), /Duplicate/)
  for (const patch of [
    { id: 'private-other' }, { planHash: 'b'.repeat(64) }, { taskHash: plan.planHash },
    { arm: 'constructor' }, { attempt: 0 }, { attempt: 1.1 }, { attempt: 2 ** 53 },
    { actualModel: 'large' }, { actualEffort: 'high' }, { status: 'error' },
    { actualEnvironmentHash: 'b'.repeat(64) }, { actualEnvironmentHash: undefined },
    { tests: { ...run.tests, extra: true } }, { mode: 'shadow' },
    { status: 'no_patch' }, { tests: null }, { tests: { ...run.tests, passToPass: undefined } },
    ...[0, -1, 0.5, '1', 2 ** 53].map(passed => ({
      tests: { ...run.tests, failToPass: { passed, failed: 0, skipped: 0 } },
    })),
  ]) {
    assert.throws(() => gradePairs(plan, [...attempts, { ...run, attempt: 2, ...patch }]),
      error => !error.message.includes('private'))
  }
  plan.tasks.push(plan.tasks[0])
  assert.throws(() => gradePairs(plan, []), /duplicate task/)
})
