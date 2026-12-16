import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { routeIssues, compareHistory, replayVerified } from '../eval/verified-replay.mjs'

const lite = 'claude-haiku-4-5'
const flagship = 'claude-opus-4-5'

test('historical comparison joins by id, counts ties, and never infers missing evidence', () => {
  const choices = ['one', 'two', 'three', 'four', 'five'].map((id, i) => ({
    id, model: i === 4 ? null : i === 3 ? flagship : lite, effort: 'high', match: 'fallback',
  }))
  const data = new Map([
    [lite, new Map([['two', false], ['one', true], ['three', false], ['four', false]])],
    [flagship, new Map([['one', false], ['two', true], ['three', false], ['four', true]])],
  ])
  const result = compareHistory(choices, data)
  assert.equal(result.kind, 'historical-model-only')
  assert.equal(result.total, 5)
  assert.equal(result.paired, 4)
  assert.equal(result.different, 3)
  assert.equal(result.fallback, 4)
  assert.equal(result.noRecommendation, 1)
  assert.deepEqual(result.auto, { resolved: 2, rate: 0.5 })
  assert.deepEqual(result.fixed, result.auto)
  for (const key of ['wins', 'losses', 'bothResolved', 'neitherResolved']) assert.equal(result[key], 1)
  assert.equal(result.delta, 0)
  assert.equal(result.firstAttemptRate, null)
  assert.equal(result.regressionRate, null)
  assert.throws(() => compareHistory([...choices, choices[0]], data), /Duplicate/)
  data.get(lite).set('one', 1)
  assert.throws(() => compareHistory(choices, data), /verdict/)
  data.get(lite).delete('one')
  assert.throws(() => compareHistory(choices, data), /verdict/)
})

test('historical routing ignores task ids and public verdicts, and input hashes reject substitutions', t => {
  const problem = 'A private example of a failing parser'
  const [a, b] = routeIssues([['one', problem], ['two', problem]])
  assert.deepEqual(a, { ...b, id: 'one' })
  assert.ok(a.model)
  assert.ok(!JSON.stringify(a).includes(problem))
  const dir = mkdtempSync(join(tmpdir(), 'amr-verified-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const rows = Array.from({ length: 500 }, (_, i) => JSON.stringify({ instance_id: String(i), problem_statement: problem }))
  writeFileSync(join(dir, 'issues.jsonl'), rows.join('\n'))
  assert.throws(() => replayVerified(dir), /Unexpected SWE-bench snapshot/)
})
