import { randomUUID } from 'node:crypto'
import { closeSync, openSync, writeFileSync } from 'node:fs'
import { buildPlan } from './paired.mjs'
import { gradePairs, pairedReport } from './paired-grade.mjs'

const fields = new Set(['actualModel', 'actualEffort', 'actualEnvironmentHash', 'status', 'tests'])

function snapshotResult(value) {
  if (!value || typeof value !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).some(key => !fields.has(key))) throw new TypeError('Invalid host result')
  // Detach nested test counts before validation and serialization.
  return structuredClone(value)
}

// The host supplies independent execution environments and reports observed values.
export async function runPairs(manifest, { execute, out } = {}) {
  if (typeof execute !== 'function' || typeof out !== 'string' || !out) throw new TypeError('Expected execute and out')
  let stage = 'prepare paired plan'
  let fd
  try {
    const input = structuredClone(manifest)
    const plan = buildPlan(input)
    const attempts = []
    stage = 'create new attempt file'
    fd = openSync(out, 'wx', 0o600)
    for (const [index, task] of plan.tasks.entries()) {
      const { id, repo, baseCommit, prompt } = input.tasks[index]
      for (const arm of index % 2 ? ['fixed', 'auto'] : ['auto', 'fixed']) {
        if (!task[arm]) continue
        const { model, effort } = task[arm]
        stage = 'execute paired task'
        const result = await execute({ id, repo, baseCommit, prompt, model, effort, sessionId: randomUUID() })
        stage = 'validate host result'
        const row = { ...snapshotResult(result), planHash: plan.planHash, taskHash: task.taskHash, id, arm, attempt: 1 }
        gradePairs({ ...plan, tasks: [task] }, [row])
        stage = 'write attempt'
        writeFileSync(fd, JSON.stringify(row) + '\n')
        attempts.push(row)
      }
    }
    stage = 'grade paired tasks'
    return pairedReport(plan, attempts)
  } catch {
    throw new Error(`Cannot ${stage}`)
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { throw new Error('Cannot close attempt file') }
    }
  }
}
