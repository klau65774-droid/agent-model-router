import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { decide } from '../router.mjs'
import { diagnoseRepairs } from '../eval/repair-diagnostics.mjs'

const script = fileURLToPath(new URL('../eval/repair-diagnostics.mjs', import.meta.url))
const availableModels = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-astra']
const statement = 'PRIVATE_CANARY: handle a missing value in the parser'
const prompt = 'Fix the bug in this repository and keep existing tests passing.\n\n' + statement

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'diagnostics-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const issues = [statement, 'second issue'].map((problem_statement, i) =>
    JSON.stringify({ instance_id: 'private-' + i, problem_statement }))
  writeFileSync(join(dir, 'issues.jsonl'), issues.join('\n'))
  const tasks = [{ id: 'private-0', prompt }]
  writeFileSync(join(dir, 'paired-manifest.json'), JSON.stringify({ availableModels, tasks }))
  return dir
}

test('aggregates only the two prompt sources and preserves the original baseline', t => {
  const dir = fixture(t)
  const cli = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' })
  assert.equal(cli.status, 0)
  assert.doesNotMatch(cli.stdout, /PRIVATE_CANARY|private-0|diagnostics-|Fix the bug/)
  const { current, historical } = JSON.parse(cli.stdout)
  assert.equal(current.total, 1)
  assert.equal(historical.total, 2)
  const direct = decide(prompt, { availableModels, profile: 'all', mode: 'active', preset: 'balanced' })
  const { baseline, equalPrice, equalSpeed, equalBoth, noPhysics, off, noPrefix } = current.scenarios
  assert.equal(baseline.selected[direct.recommendation.tier], 1)
  assert.equal(baseline.changed, 0)
  assert.equal(baseline.profile.taskType[direct.profile.taskType.value], 1)
  assert.equal(baseline.hold.triggered, Number(direct.policy.hold))
  assert.equal(noPrefix.profile.taskType[decide(statement, { availableModels, mode: 'active' }).profile.taskType.value], 1)
  for (const candidate of direct.ranking) {
    const { tier } = candidate
    assert.equal(baseline.scores[tier].means.total, candidate.total)
    assert.equal(equalPrice.scores[tier].means.costScore, equalPrice.scores.pro.means.costScore)
    assert.equal(equalSpeed.scores[tier].means.speedScore, 100)
    assert.equal(equalBoth.scores[tier].means.quality, candidate.quality)
    assert.equal(noPhysics.scores[tier].penalized, 0)
    assert.equal(off.scores[tier].physicsKnown, 0)
  }
  for (const result of Object.values(historical.scenarios)) {
    assert.equal(Object.values(result.selected).reduce((a, b) => a + b), 2)
    assert.equal(result.scores.lite.fallback, historical.scenarios.baseline.scores.lite.fallback)
  }
})

test('rejects mismatched inputs and hides parse errors and paths', t => {
  const dir = fixture(t)
  const path = join(dir, 'issues.jsonl')
  writeFileSync(path, JSON.stringify({ instance_id: 'private-0', problem_statement: 'changed' }))
  assert.throws(() => diagnoseRepairs(dir), /manifest/)
  writeFileSync(path, statement)
  const cli = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' })
  assert.equal(cli.status, 2)
  assert.equal(cli.stdout, '')
  assert.doesNotMatch(cli.stderr, /PRIVATE_CANARY|diagnostics-/)
})
