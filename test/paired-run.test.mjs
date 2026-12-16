import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runPairs } from '../eval/paired-run.mjs'
import { buildPlan } from '../eval/paired.mjs'
import { gradePairs } from '../eval/paired-grade.mjs'

const environmentHash = 'c'.repeat(64)

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'amr-run-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const manifest = {
    schemaVersion: 1, flagship: 'kimi-k3', availableModels: ['kimi-k3', 'kimi-k2.6'],
    tasks: ['Fix parser typo', 'Fix output typo'].map((prompt, i) => ({
      id: 'case-' + i, repo: 'example/internal', baseCommit: 'a'.repeat(40),
      prompt, failToPass: 1, passToPass: 2, environmentHash,
    })),
  }
  return { manifest, out: join(dir, 'attempts.jsonl') }
}

function completed({ model, effort }) {
  return {
    actualModel: model, actualEffort: effort, actualEnvironmentHash: environmentHash, status: 'completed',
    tests: {
      failToPass: { passed: 1, failed: 0, skipped: 0 },
      passToPass: { passed: 2, failed: 0, skipped: 0 },
    },
  }
}

test('host receives only independent execution inputs, alternates first arm and preserves snapshots', async t => {
  const { manifest, out } = fixture(t)
  const plan = buildPlan(manifest)
  const calls = []
  const prompts = manifest.tasks.map(task => task.prompt)
  let previous
  const report = await runPairs(manifest, { out, async execute(input) {
    calls.push(input)
    manifest.tasks[1].prompt = 'changed'
    if (previous) previous.tests.passToPass.passed = 0
    previous = completed(input)
    return previous
  } })
  const raw = readFileSync(out, 'utf8')
  const rows = raw.trim().split('\n').map(JSON.parse)
  assert.deepEqual(rows.map(row => row.arm), ['auto', 'fixed', 'fixed', 'auto'])
  assert.equal(new Set(calls.map(call => call.sessionId)).size, 4)
  for (const [i, call] of calls.entries()) {
    const index = Math.floor(i / 2)
    const task = plan.tasks[index]
    assert.match(call.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.deepEqual(call, {
      id: task.id, repo: 'example/internal', baseCommit: 'a'.repeat(40), prompt: prompts[index],
      ...task[rows[i].arm], sessionId: call.sessionId,
    })
    for (const value of [call.repo, call.baseCommit, call.prompt, call.sessionId]) {
      assert.ok(!raw.includes(value) && !JSON.stringify(report).includes(value))
    }
  }
  assert.equal(report.paired, 2)
  assert.deepEqual(report, {
    kind: 'paired-first-attempt', planHash: plan.planHash, policyVersion: plan.policyVersion,
    flagship: plan.flagship, ...gradePairs(plan, rows),
  })
  if (process.platform !== 'win32') assert.equal(statSync(out).mode & 0o777, 0o600)
})

test('exclusive output creation precedes all host calls and masks private paths', async t => {
  const { manifest, out } = fixture(t)
  writeFileSync(out, 'keep')
  let calls = 0
  for (const path of [out, join(out, 'missing')]) {
    await assert.rejects(runPairs(manifest, { out: path, execute() { calls++ } }), {
      message: 'Cannot create new attempt file',
    })
  }
  assert.equal(calls, 0)
  assert.equal(readFileSync(out, 'utf8'), 'keep')
})

test('host failure leaves the first verified record on disk and masks the exception', async t => {
  const { manifest, out } = fixture(t)
  let calls = 0, first
  await assert.rejects(runPairs(manifest, { out, async execute(input) {
    if (++calls === 1) return completed(input)
    first = readFileSync(out, 'utf8')
    throw new Error('private host data')
  } }), { message: 'Cannot execute paired task' })
  assert.equal(calls, 2)
  assert.equal(JSON.parse(first).arm, 'auto')
  assert.equal(readFileSync(out, 'utf8'), first)
})

test('rejects identity overrides, extra data and unverified measurements before writing', async t => {
  for (const patch of [
    { arm: 'auto' }, { attempt: 1 }, { id: 'case-0' }, { planHash: 'private' }, { extra: 'private' },
    { actualModel: undefined }, { actualEffort: 'invalid' }, { actualEnvironmentHash: 'd'.repeat(64) },
    { tests: {} },
  ]) {
    const { manifest, out } = fixture(t)
    await assert.rejects(runPairs(manifest, { out, execute: input => ({ ...completed(input), ...patch }) }),
      { message: 'Cannot validate host result' })
    assert.equal(readFileSync(out, 'utf8'), '')
  }
})

test('skips a null recommendation and reports incomplete coverage', async t => {
  const { manifest, out } = fixture(t)
  manifest.flagship = 'deepseek-v4-pro'
  manifest.availableModels = [manifest.flagship, 'kimi-k3']
  manifest.tasks = [{ ...manifest.tasks[0], prompt: 'Analyze this screenshot' }]
  const report = await runPairs(manifest, { out, execute: completed })
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).arm, 'auto')
  assert.equal(report.fixed.noRecommendation, 1)
  assert.equal(report.paired, 0)
})
