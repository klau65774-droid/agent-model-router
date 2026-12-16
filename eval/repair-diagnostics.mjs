import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { decide, filterModelsByWhitelist, modelsFor, POLICY_VERSION } from '../router.mjs'

const prefix = 'Fix the bug in this repository and keep existing tests passing.\n\n'
const historical = ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-5']

// Hold all price or throughput fields at the middle model's values, including simulator inputs.
function equalize(models, price, speed) {
  const ref = models[1]
  return models.map(model => {
    const copy = { ...model }
    if (price) for (const key of ['priceIn', 'priceOut', 'priceInCached']) copy[key] = ref[key]
    if (speed) copy.speedTps = ref.speedTps
    if (model.physics && ref.physics) {
      copy.physics = { ...model.physics }
      if (price) for (const key of ['inputCostPer1M', 'outputCostPer1M']) copy.physics[key] = ref.physics[key]
      if (speed) for (const key of ['baseTtftMs', 'prefillTps', 'decodeTps']) copy.physics[key] = ref.physics[key]
    }
    return copy
  })
}

function scenarios(availableModels) {
  const { models } = filterModelsByWhitelist(modelsFor('all'), availableModels)
  return {
    baseline: {}, equalPrice: { models: equalize(models, true, false) },
    equalSpeed: { models: equalize(models, false, true) },
    equalBoth: { models: equalize(models, true, true) },
    quality: { preset: 'quality' }, off: { mode: 'off' },
    noPhysics: { vnext: { maxPhysicsPenalty: 0 } }, noPrefix: {},
  }
}

const mean = (sum, n) => n ? Number((sum / n).toFixed(3)) : null
const count = (bucket, key) => { bucket[key] = (bucket[key] ?? 0) + 1 }
const tiers = ['lite', 'pro', 'flagship']
const distribution = () => ({ lite: 0, pro: 0, flagship: 0, none: 0 })

function summarize(prompts, availableModels) {
  const baseline = []
  const results = {}
  for (const [name, variant] of Object.entries(scenarios(availableModels))) {
    // Already resolved model copies must not be re-matched as exact catalog entries.
    const pool = variant.models ? {} : { availableModels }
    const options = { profile: 'all', mode: 'active', preset: 'balanced', ...pool, ...variant }
    const profile = { taskType: {}, effort: {}, ambiguity: {}, stakes: {}, complexity: {} }
    const hold = { triggered: 0, tierRaised: 0, effortRaised: 0, before: distribution() }
    const selected = distribution()
    const scores = Object.fromEntries(tiers.map(tier => [tier, {
      n: 0, calibrated: 0, fallback: 0, physicsKnown: 0, penalized: 0,
      means: { quality: 0, costScore: 0, speedScore: 0, total: 0, calibrationDelta: 0, physicsPenalty: 0 },
    }]))
    let changed = 0
    for (const [i, prompt] of prompts.entries()) {
      const report = decide(name === 'noPrefix' ? prompt.slice(prefix.length) : prompt, options)
      const { profile: p, policy: { gate }, recommendation } = report
      if (name === 'baseline') baseline.push(recommendation?.model)
      if (recommendation?.model !== baseline[i]) changed++
      count(selected, recommendation?.tier ?? 'none')
      count(profile.taskType, p.taskType.value)
      count(profile.effort, p.effort.value)
      count(profile.ambiguity, p.ambiguity.value)
      count(profile.stakes, p.stakes)
      count(profile.complexity, p.complexity.value)
      count(hold.before, gate.before?.tier ?? 'none')
      if (gate.triggered) hold.triggered++
      if (gate.tierRaised) hold.tierRaised++
      if (gate.effortRaised) hold.effortRaised++
      for (const candidate of report.ranking) {
        const score = scores[candidate.tier]
        const physics = report.vnext?.candidates.find(item => item.id === candidate.id)
        score.n++
        if (candidate.scoreKind === 'calibrated') score.calibrated++
        if (candidate.catalogMatch === 'fallback') score.fallback++
        if (physics?.physicsKnown) score.physicsKnown++
        if (physics?.physicsPenalty > 0) score.penalized++
        for (const key of Object.keys(score.means)) {
          score.means[key] += key === 'physicsPenalty' ? physics?.physicsPenalty ?? 0 : candidate[key]
        }
      }
    }
    for (const { n, means } of Object.values(scores)) {
      for (const key of Object.keys(means)) means[key] = mean(means[key], n)
    }
    results[name] = { selected, changed, profile, hold, scores }
  }
  return { total: prompts.length, scenarios: results }
}

export function diagnoseRepairs(directory) {
  const read = file => readFileSync(join(directory, file), 'utf8').replace(/^\uFEFF/, '').trim()
  const manifest = JSON.parse(read('paired-manifest.json'))
  const issues = new Map()
  for (const line of read('issues.jsonl').split(/\r?\n/)) {
    const { instance_id: id, problem_statement: text } = JSON.parse(line)
    if (typeof id !== 'string' || !id || issues.has(id) || typeof text !== 'string' || !text.trim()) {
      throw new Error('Invalid issue')
    }
    issues.set(id, prefix + text)
  }
  const { availableModels, tasks } = manifest
  const current = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-astra']
  if (JSON.stringify(availableModels) !== JSON.stringify(current) || !Array.isArray(tasks) || !tasks.length ||
      new Set(tasks.map(t => t.id)).size !== tasks.length ||
      tasks.some(t => !issues.has(t.id) || t.prompt !== issues.get(t.id))) throw new Error('Unexpected manifest')
  return {
    policyVersion: POLICY_VERSION, tiers,
    current: summarize(tasks.map(t => t.prompt), current),
    historical: summarize([...issues.values()], historical),
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (process.argv.length !== 3) throw new Error()
    process.stdout.write(JSON.stringify(diagnoseRepairs(process.argv[2]), null, 2) + '\n')
  } catch {
    console.error('Expected repair-diagnostics.mjs DATA_DIR with matching paired-manifest.json and issues.jsonl')
    process.exitCode = 2
  }
}
