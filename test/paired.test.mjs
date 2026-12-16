import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decide, POLICY_VERSION } from '../router.mjs'
import { buildPlan } from '../eval/paired.mjs'

const task = {
  id: 'bug-001', repo: 'example/internal', baseCommit: 'a'.repeat(40),
  prompt: 'Fix the typo in the parser error', failToPass: 1, passToPass: 10, environmentHash: 'b'.repeat(64),
}
const manifest = {
  schemaVersion: 1, flagship: 'kimi-k3', availableModels: ['kimi-k3', 'kimi-k2.6'], tasks: [task],
}

test('paired plans use prompt-only active routing and withhold private task inputs', () => {
  const plan = buildPlan(manifest)
  assert.deepEqual(plan, buildPlan(JSON.parse(JSON.stringify(manifest))))
  assert.equal(plan.policyVersion, POLICY_VERSION)
  assert.match(plan.planHash, /^[a-f0-9]{64}$/)
  const [row] = plan.tasks
  assert.match(row.taskHash, /^[a-f0-9]{64}$/)
  for (const availableModels of [manifest.availableModels, [manifest.flagship]]) {
    const { model, effort } = decide(task.prompt, { mode: 'active', preset: 'balanced', availableModels }).recommendation
    assert.deepEqual(availableModels.length === 1 ? row.fixed : row.auto, { model, effort })
  }
  assert.equal(row.auto.effort, row.fixed.effort)
  assert.equal(row.fixed.model, manifest.flagship)
  assert.equal(row.environmentHash, task.environmentHash)
  for (const value of [task.repo, task.baseCommit, task.prompt]) {
    assert.ok(!JSON.stringify(plan).includes(value))
  }
  for (const patch of [{ failToPass: 4 }, { environmentHash: 'e'.repeat(64) }, { repo: 'test/production' }]) {
    const next = buildPlan({ ...manifest, tasks: [{ ...task, ...patch }] })
    assert.notEqual(next.planHash, plan.planHash)
    assert.notEqual(next.tasks[0].taskHash, row.taskHash)
    for (const arm of ['auto', 'fixed']) assert.deepEqual(next.tasks[0][arm], row[arm])
  }
  const expanded = buildPlan({ ...manifest, availableModels: [...manifest.availableModels, 'kimi-k3.1-pro'] })
  assert.notEqual(expanded.planHash, plan.planHash)
})

test('paired plans reject ambiguous tasks, unknown fields, aliases, retired and fallback models', () => {
  for (const patch of [
    { tasks: [] }, { schemaVersion: 2 }, { flagship: 'kimi-k2.6' }, { flagship: 'kimi-k3.1-pro' },
    { tasks: [task, { ...task, prompt: 'a different issue' }] }, { tasks: [task, { ...task, id: 'dup' }] },
    ...['kimi-k3', 'KIMI-K2.6', 'grok-4.1-fast', 'new-unknown'].map(id => ({ availableModels: ['kimi-k3', id] })),
    { availableModels: ['kimi-k3'] },
  ]) assert.throws(() => buildPlan({ ...manifest, ...patch }))
  for (const patch of [
    { id: '../file' }, { id: 'repo/name' }, { repo: '../name' }, { prompt: ' ' }, { label: 'high' },
    { baseCommit: 'HEAD' }, { environmentHash: 'f' }, { failToPass: 0 }, { passToPass: 2.5 },
  ]) assert.throws(() => buildPlan({ ...manifest, tasks: [{ ...task, ...patch }] }))
})

test('paired CLI rebuilds the manifest, checks coverage, redacts parse errors and never overwrites', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'amr-paired-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const script = fileURLToPath(new URL('../eval/paired.mjs', import.meta.url))
  function run(command, ...args) {
    return spawnSync(process.execPath, [script, command, '--manifest', 'manifest.json', ...args], { cwd, encoding: 'utf8' })
  }
  const batch = { ...manifest, tasks: [task, { ...task, id: 'bug-002', prompt: 'Repair sorting for empty input' }] }
  writeFileSync(join(cwd, 'manifest.json'), JSON.stringify(batch))
  const out = ['--out', 'plan.json']
  const result = run('plan', ...out)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(run('plan', ...out).status, 2)
  const plan = JSON.parse(readFileSync(join(cwd, 'plan.json'), 'utf8'))
  assert.deepEqual(plan, buildPlan(batch))
  const records = plan.tasks.flatMap(row => ['auto', 'fixed'].map(arm => JSON.stringify({
    planHash: plan.planHash, taskHash: row.taskHash, id: row.id, arm, attempt: 1,
    actualModel: row[arm].model, actualEffort: row[arm].effort, actualEnvironmentHash: row.environmentHash, status: 'no_patch',
  })))
  const grade = (...flags) => run('grade', '--attempts', 'runs.jsonl', ...flags)
  const writeRuns = text => writeFileSync(join(cwd, 'runs.jsonl'), text)
  for (const n of [0, 3, 4]) {
    writeRuns(records.slice(0, n).join('\r\n'))
    const checked = grade('--check')
    assert.equal(checked.status, n === 4 ? 0 : 1, checked.stderr)
    assert.equal(JSON.parse(checked.stdout).paired, Math.floor(n / 2))
  }
  writeRuns('not-json-private-text')
  const error = grade()
  assert.equal(error.status, 2)
  assert.doesNotMatch(error.stderr, /private-text/)
  writeRuns(records.join('\n'))
  writeFileSync(join(cwd, 'manifest.json'), JSON.stringify(manifest))
  assert.equal(grade().status, 2)
})
