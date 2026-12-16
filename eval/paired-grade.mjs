const arms = ['auto', 'fixed']
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)
const named = value => typeof value === 'string' && value.trim().length > 0
const positive = n => Number.isSafeInteger(n) && n > 0
const rate = (count, n) => n ? count / n : null
const runFields = new Set(['planHash', 'taskHash', 'id', 'arm', 'attempt', 'actualModel', 'actualEffort',
  'actualEnvironmentHash', 'status', 'tests'])
const plain = value => !!value && [null, Object.prototype].includes(Object.getPrototypeOf(value))

// Only verdicts are shared with archival replay. It cannot supply first-attempt or regression evidence.
export function pairedOutcomes(paired, autoResolved, fixedResolved, bothResolved) {
  const wins = autoResolved - bothResolved
  const losses = fixedResolved - bothResolved
  return {
    wins, losses, bothResolved, neitherResolved: paired - bothResolved - wins - losses,
    delta: rate(wins - losses, paired),
  }
}

function validateSuite(suite, expected) {
  const { passed, failed, skipped } = suite ?? {}
  if (!plain(suite) || Object.keys(suite).length !== 3 ||
      ![passed, failed, skipped].every(n => Number.isSafeInteger(n) && n >= 0) ||
      passed + failed + skipped !== expected) throw new Error('Invalid or incomplete test counts')
}

function indexAttempts(plan, attempts) {
  if (plan?.schemaVersion !== 1 || !hash(plan.planHash) || !Array.isArray(plan.tasks)) {
    throw new Error('Invalid paired plan')
  }
  if (!Array.isArray(attempts)) throw new Error('Expected an array of attempts')
  const rows = new Map()
  for (const task of plan.tasks) {
    if (!named(task?.id) || rows.has(task.id) || !hash(task.taskHash) || !hash(task.environmentHash) ||
        !positive(task.failToPass) || !positive(task.passToPass)) throw new Error('Invalid or duplicate task')
    for (const arm of arms) {
      const choice = task[arm]
      if (choice !== null && (!named(choice?.model) || !named(choice?.effort))) {
        throw new Error('Invalid planned model or effort')
      }
    }
    rows.set(task.id, { task, auto: new Map(), fixed: new Map() })
  }

  // Validate retries too, even when the first attempt is absent.
  for (const run of attempts) {
    const row = rows.get(run?.id)
    if (!row || run.planHash !== plan.planHash || run.taskHash !== row.task.taskHash) {
      throw new Error('Unknown task or mismatched plan/task hash')
    }
    if (Object.keys(run).some(key => !runFields.has(key))) throw new Error('Unexpected attempt field')
    if (run.actualEnvironmentHash !== row.task.environmentHash) throw new Error('Execution environment mismatch')
    if (!arms.includes(run.arm) || !positive(run.attempt)) throw new Error('Invalid arm or attempt number')
    const choice = row.task[run.arm]
    if (!choice || choice.model !== run.actualModel || choice.effort !== run.actualEffort) {
      throw new Error('Actual model or effort does not match plan')
    }
    const runs = row[run.arm]
    if (runs.has(run.attempt)) throw new Error('Duplicate attempt')
    if (run.status === 'completed') {
      if (!plain(run.tests) || Object.keys(run.tests).length !== 2) throw new Error('Invalid test groups')
      validateSuite(run.tests?.failToPass, row.task.failToPass)
      validateSuite(run.tests?.passToPass, row.task.passToPass)
    } else if (!['no_patch', 'infra_error'].includes(run.status) || run.tests !== undefined) {
      throw new Error('Invalid attempt status or unexpected tests')
    }
    runs.set(run.attempt, run)
  }
  return rows
}

export function pairedReport(plan, attempts) {
  return {
    kind: 'paired-first-attempt', planHash: plan.planHash, policyVersion: plan.policyVersion,
    flagship: plan.flagship, ...gradePairs(plan, attempts),
  }
}

function counters() {
  return {
    resolved: 0, regressions: 0, missing: 0, infraErrors: 0,
    noRecommendation: 0, retries: 0, noPatch: 0, skipped: 0,
  }
}

// Diagnostics cover the entire plan. A missing verdict excludes both arms from scoring.
function first(row, arm, stats) {
  const runs = row[arm]
  const run = runs.get(1)
  stats.retries += runs.size - Number(Boolean(run))
  if (!row.task[arm]) stats.noRecommendation++
  else if (!run) stats.missing++
  else if (run.status === 'infra_error') stats.infraErrors++
  else if (run.status === 'no_patch') {
    stats.noPatch++
    return { resolved: false, regression: null }
  } else {
    const { failToPass, passToPass } = run.tests
    const skipped = failToPass.skipped + passToPass.skipped > 0
    if (skipped) stats.skipped++
    return {
      resolved: !skipped && !failToPass.failed && !passToPass.failed,
      regression: passToPass.skipped ? null : passToPass.failed > 0,
    }
  }
  return null
}

// The caller verifies the plan digest. Never echo imported task or attempt content.
export function gradePairs(plan, attempts) {
  const rows = indexAttempts(plan, attempts)
  const auto = counters()
  const fixed = counters()
  let paired = 0, regressionPaired = 0, bothResolved = 0
  for (const row of rows.values()) {
    const a = first(row, 'auto', auto)
    const b = first(row, 'fixed', fixed)
    if (!a || !b) continue
    paired++
    if (a.resolved) auto.resolved++
    if (b.resolved) fixed.resolved++
    if (a.resolved && b.resolved) bothResolved++
    if (a.regression === null || b.regression === null) continue
    regressionPaired++
    if (a.regression) auto.regressions++
    if (b.regression) fixed.regressions++
  }
  for (const stats of [auto, fixed]) {
    stats.successRate = rate(stats.resolved, paired)
    stats.regressionRate = rate(stats.regressions, regressionPaired)
  }
  return {
    total: rows.size, paired, coverage: rate(paired, rows.size), excluded: rows.size - paired,
    auto, fixed, regressionPaired, ...pairedOutcomes(paired, auto.resolved, fixed.resolved, bothResolved),
  }
}
