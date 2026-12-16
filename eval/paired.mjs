import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { decide, modelsFor, POLICY_VERSION } from '../router.mjs'
import { modelIdentifier } from '../lib/metadata.mjs'
import { digest } from './fixtures.mjs'
import { pairedReport } from './paired-grade.mjs'

const routing = { mode: 'active', preset: 'balanced', profile: 'all' }
const hash = value => digest(JSON.stringify(value))
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value)
const positive = value => Number.isSafeInteger(value) && value > 0

function requireFields(value, keys, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new TypeError(`Invalid ${name} fields`)
  }
}

// Keep the prompt as the only task input observable to either arm.
function choose(prompt, availableModels) {
  const { recommendation } = decide(prompt, { ...routing, availableModels })
  if (!recommendation) return null
  const { model, effort, catalogMatch } = recommendation
  if (catalogMatch !== 'exact' || !availableModels.includes(model)) throw new Error('Unexpected model mapping')
  return { model, effort }
}

export function buildPlan(manifest) {
  requireFields(manifest, ['schemaVersion', 'flagship', 'availableModels', 'tasks'], 'manifest')
  const { schemaVersion, flagship, availableModels } = manifest
  if (schemaVersion !== 1) throw new TypeError('Unsupported schemaVersion')
  const catalog = new Map(modelsFor('all').filter(m => !m.deprecated).map(m => [m.id, m]))
  if (!Array.isArray(availableModels) || availableModels.length < 2 ||
      new Set(availableModels).size !== availableModels.length ||
      !Array.from(availableModels).every(id => catalog.has(id))) {
    throw new TypeError('availableModels must contain distinct, active catalog IDs')
  }
  if (!availableModels.includes(flagship) || catalog.get(flagship).tier !== 'flagship') {
    throw new TypeError('Expected an available flagship')
  }
  if (!Array.isArray(manifest.tasks) || !manifest.tasks.length) throw new TypeError('Expected nonempty tasks')
  const ids = new Set()
  const cases = new Set()
  const tasks = Array.from(manifest.tasks, (task, index) => {
    const name = `tasks[${index}]`
    requireFields(task, ['id', 'repo', 'baseCommit', 'prompt', 'failToPass', 'passToPass', 'environmentHash'], name)
    const { id, repo, baseCommit, prompt, failToPass, passToPass, environmentHash } = task
    if (!matches(id, /^[a-z0-9][a-z0-9_.-]{0,127}$/i) || !modelIdentifier(id) ||
        !matches(repo, /^[a-z0-9][a-z0-9_-]*\/(?!\.{1,2}$)[a-z0-9_.-]+$/i) ||
        !matches(baseCommit, /^[0-9a-f]{40}$/i) || !matches(environmentHash, /^[0-9a-f]{64}$/i) ||
        typeof prompt !== 'string' || !prompt.trim() || !positive(failToPass) || !positive(passToPass)) {
      throw new TypeError(`Invalid ${name}`)
    }
    const identity = hash([repo.toLowerCase(), baseCommit.toLowerCase(), prompt.trim()])
    if (ids.has(id) || cases.has(identity)) throw new TypeError(`Duplicate ${name}`)
    ids.add(id)
    cases.add(identity)
    const taskHash = hash({ id, repo, baseCommit, prompt, failToPass, passToPass, environmentHash })
    return { id, taskHash, environmentHash, failToPass, passToPass,
      auto: choose(prompt, availableModels), fixed: choose(prompt, [flagship]) }
  })
  const plan = { schemaVersion, policyVersion: POLICY_VERSION, flagship, availableModels: [...availableModels], tasks }
  const planHash = hash({ plan, routing, models: availableModels.map(id => catalog.get(id)) })
  return { ...plan, planHash }
}

function parse(text, source) {
  try { return JSON.parse(text) } catch { throw new TypeError(`Invalid JSON in ${source}`) }
}

function read(path) {
  try { return readFileSync(path, 'utf8').replace(/^\uFEFF/, '') } catch { throw new Error('Cannot read input file') }
}

async function main([command, ...args]) {
  const grade = command === 'grade'
  if (!grade && command !== 'plan') throw new Error('Expected plan or grade')
  const options = {}
  while (args.length) {
    const flag = args.shift()
    if (Object.hasOwn(options, flag)) throw new Error('Duplicate option')
    if (grade && flag === '--check') options[flag] = true
    else if (flag === '--manifest' || flag === '--out' || (grade && flag === '--attempts')) {
      if (!args[0] || args[0].startsWith('--')) throw new Error(`Missing path for ${flag}`)
      options[flag] = args.shift()
    } else throw new Error('Unexpected option')
  }
  if (!options['--manifest'] || (grade && !options['--attempts'])) throw new Error('Missing required input')
  const plan = buildPlan(parse(read(options['--manifest']), 'manifest'))
  let result = plan
  if (grade) {
    const attempts = []
    for (const [index, line] of read(options['--attempts']).split(/\r?\n/).entries()) {
      if (line.trim()) attempts.push(parse(line, `attempts line ${index + 1}`))
    }
    result = pairedReport(plan, attempts)
    if (options['--check'] && (!result.paired || result.paired !== plan.tasks.length)) process.exitCode = 1
  }
  const json = JSON.stringify(result, null, 2) + '\n'
  if (options['--out']) {
    try { writeFileSync(options['--out'], json, { flag: 'wx', mode: 0o600 }) }
    catch { throw new Error('Cannot create output file (existing files are never overwritten)') }
  } else process.stdout.write(json)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await main(process.argv.slice(2)) } catch (error) {
    console.error(JSON.stringify({ error: error.message }))
    process.exitCode = 2
  }
}
