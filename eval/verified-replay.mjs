// Historical, model-only comparison. Never turn a leaderboard bit into a made-up test result.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { decide, POLICY_VERSION } from '../router.mjs'
import { digest } from './fixtures.mjs'
import { pairedOutcomes } from './paired-grade.mjs'

// Hash sorted [instance_id, problem_statement] or [instance_id, resolved] tuples, independent of JSON whitespace.
const hashes = {
  issues: 'f88fd9467bd7376e328f65fcd6d1d246c10db9bd53e87448550fc619aa869056',
  haiku: 'b65c4663f1c7a456bfa1a8bb96cfd9fcca6045bd813ef3c92181601b1dcc598b',
  sonnet: 'ca0da8e1f2aed67db18311a7292c0b248f6a0e744cec95e19c8f9f14b1222069',
  opus: '0fefeb6eccee1ea9ce9226501e915ee0cd900e33d836afb88e71e4d2b5d7f1c7',
}
const models = { haiku: 'claude-haiku-4-5', sonnet: 'claude-sonnet-4-5', opus: 'claude-opus-4-5' }
const prefix = 'Fix the bug in this repository and keep existing tests passing.\n\n'

function checked(rows, key) {
  rows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  if (rows.length !== 500 || digest(JSON.stringify(rows)) !== hashes[key]) {
    throw new Error('Unexpected SWE-bench snapshot')
  }
  return new Map(rows)
}

// Complete all decisions before loading any outcome. The raw problem statement is the only variable input.
export function routeIssues(issues) {
  const availableModels = Object.values(models)
  return Array.from(issues, ([id, statement]) => {
    const { recommendation: choice } = decide(prefix + statement, { availableModels, profile: 'all', mode: 'active', preset: 'balanced' })
    if (choice && !availableModels.includes(choice.model)) throw new Error('Unrecognized historical model')
    return { id, model: choice?.model ?? null, effort: choice?.effort ?? null, match: choice?.catalogMatch ?? null }
  })
}

export function compareHistory(choices, outcomes) {
  const ids = new Set()
  let paired = 0, auto = 0, fixed = 0, both = 0, different = 0, fallback = 0, high = 0
  const selected = Object.fromEntries(Object.values(models).map(model => [model, 0]))
  for (const { id, model, effort, match } of choices) {
    if (ids.has(id)) throw new Error('Duplicate historical task')
    ids.add(id)
    if (model === null) continue
    const a = outcomes.get(model)?.get(id)
    const b = outcomes.get(models.opus)?.get(id)
    if (!Object.hasOwn(selected, model) || typeof a !== 'boolean' || typeof b !== 'boolean') {
      throw new Error('Missing historical verdict')
    }
    selected[model]++
    fallback += Number(match === 'fallback')
    high += Number(effort === 'high')
    different += Number(model !== models.opus)
    paired++
    auto += Number(a)
    fixed += Number(b)
    both += Number(a && b)
  }
  const total = choices.length
  const stats = resolved => ({ resolved, rate: paired ? resolved / paired : null })
  return {
    kind: 'historical-model-only', policyVersion: POLICY_VERSION,
    datasetRevision: '78f471bf655a3137b2e8a75af1501690ec009ec3',
    resultsRevision: '40f164d5b8f1d249bf95a6df8b74b577fd8e519d',
    agent: 'mini-swe-agent@2.0.0', historicalEffort: 'high', flagship: models.opus,
    total, paired, noRecommendation: total - paired, selected, different, fallback, recommendedHigh: high,
    auto: stats(auto), fixed: stats(fixed), ...pairedOutcomes(paired, auto, fixed, both),
    regressionRate: null, firstAttemptRate: null, decisionHash: digest(JSON.stringify(choices)),
  }
}

export function replayVerified(directory) {
  const read = file => readFileSync(join(directory, file), 'utf8').replace(/^\uFEFF/, '').trim()
  const rows = read('issues.jsonl').split(/\r?\n/).map(line => {
    const { instance_id, problem_statement } = JSON.parse(line)
    return [instance_id, problem_statement]
  })
  const choices = routeIssues(checked(rows, 'issues'))
  const outcomes = new Map()
  for (const [key, model] of Object.entries(models)) {
    const entries = Object.entries(JSON.parse(read(key + '.json'))).map(([id, row]) => [id, row.resolved])
    outcomes.set(model, checked(entries, key))
  }
  return compareHistory(choices, outcomes)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [dir, flag, output, ...extra] = process.argv.slice(2)
    if (!dir || extra.length || (flag !== undefined && (flag !== '--out' || !output))) throw new Error()
    const json = JSON.stringify(replayVerified(dir), null, 2) + '\n'
    if (output) writeFileSync(output, json, { flag: 'wx', mode: 0o600 })
    else process.stdout.write(json)
  } catch {
    console.error('Expected verified-replay.mjs DATA_DIR [--out NEW_FILE] with all four pinned input files')
    process.exitCode = 2
  }
}
