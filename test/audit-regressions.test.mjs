import assert from 'node:assert/strict'
import { runProcess } from '../test-support/exec.mjs'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { analyze, apiParamsFor, decide, explainRoute, modelsFor, POLICY_VERSION, rank } from '../router.mjs'
import { buildCalibration, evaluateCalibration } from '../lib/calibration.mjs'
import { readFeedbackLog, rotateFeedbackLog } from '../lib/feedback.mjs'
import { passesHardConstraints } from '../eval/evaluate.mjs'

const cwd = fileURLToPath(new URL('../', import.meta.url))
const heading = 'Translate this title.'

function model(id, overrides = {}) {
  return {
    id, name: id, tier: 'pro', priceIn: 1, priceOut: 4, speedTps: 80, contextK: 128,
    thinking: 'effort', modalities: { image: false },
    caps: { reasoning: 9, coding: 9, chinese: 9, writing: 9, agentic: 9 },
    ...overrides,
  }
}

function fixtureDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'amr-audit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function runNode(args, { input = '', log } = {}) {
  return runProcess(process.execPath, args, {
    cwd, input, timeout: 8_000,
    env: log ? { ...process.env, AMR_FEEDBACK_LOG: log } : process.env,
  })
}

function jsonOutput(result) {
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

function request(id, method, params) {
  return { jsonrpc: '2.0', id, method, params }
}

function call(id, name, args) {
  return request(id, 'tools/call', { name, arguments: args })
}

function jsonl(...rows) {
  return rows.map(row => JSON.stringify(row)).join('\n') + '\n'
}

async function mcp(frames, { config, log } = {}) {
  const result = await runNode(['mcp-server.mjs', ...(config ? ['--config', config] : [])], {
    input: frames.join('\n') + '\n', log,
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim().split(/\r?\n/).map(JSON.parse)
}

function toolResult(frame) {
  assert.ok(frame.result, JSON.stringify(frame.error))
  return JSON.parse(frame.result.content[0].text)
}

function routeEvent(index, timestamp, overrides = {}) {
  return {
    schemaVersion: 1, event: 'route', routeId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    timestamp, mode: 'recommendation', policyVersion: POLICY_VERSION,
    taskType: 'code', recommendation: { model: 'fixture' }, ...overrides,
  }
}

function feedbackEvent(route, timestamp, status, overrides = {}) {
  return {
    schemaVersion: 1, event: 'feedback', routeId: route.routeId, policyVersion: route.policyVersion,
    timestamp, actualModel: 'fixture',
    outcome: { status, criterion: { description: 'fixture result', source: 'test' } },
    ...overrides,
  }
}

test('material budget is incomplete until input tokens are provided', () => {
  const prompt = 'Extract IDs from the entire document.'
  const models = [model('budget-local')]
  const context = { expectedOutputTokens: 10, budget: { maxEstimatedUsd: 0.01 } }
  const report = decide(prompt, { models, context })
  assert.equal(report.recommendation, null)
  assert.deepEqual(report.policy.constraints, { status: 'incomplete', missingFields: ['context.inputTokens'] })
  assert.ok(report.profile.ambiguity.missingFields.includes('context.inputTokens'))
  assert.match(report.filteredOut[0].why, /context\.inputTokens/)
  assert.deepEqual(explainRoute(prompt, { models, context }).constraints, report.policy.constraints)

  const recalculate = inputTokens => decide(prompt, { models, context: { ...context, inputTokens } })
  assert.equal(recalculate(20_000).policy.constraints.status, 'no_eligible_models')
  assert.match(recalculate(20_000).filteredOut[0].why, /超出预算/)
  assert.equal(recalculate(2_000).policy.constraints.status, 'satisfied')
})

test('attachments need a host token count while inline text can use an estimate', () => {
  const models = [model('image', { modalities: { image: true } })]
  const budget = { maxEstimatedUsd: 0.01 }
  const incomplete = decide('Extract the title from the screenshot.', { models, context: { budget } })
  assert.deepEqual(incomplete.policy.constraints.missingFields, ['context.inputTokens', 'context.expectedOutputTokens'])
  for (const [prompt, inputTypes] of [
    ['Extract IDs.', ['document']], ['Extract IDs from the attached PDF.', undefined],
  ]) {
    const report = decide(prompt, { models, context: { budget, expectedOutputTokens: 10, inputTypes } })
    assert.deepEqual(report.policy.constraints.missingFields, ['context.inputTokens'])
  }
  const context = { budget, expectedOutputTokens: 10, inputTypes: ['text'] }
  const inline = decide('Extract IDs: ticket-1, ticket-2.', { models, context })
  assert.equal(inline.policy.constraints.status, 'satisfied')
  assert.equal(inline.profile.requirements.inputTokensKind, 'estimated')
})

test('the cache-adjusted budget accepts equality, rejects a real excess and handles zero', () => {
  const candidate = modelsFor('kimi').find(entry => entry.id === 'kimi-k2.8-preview')
  const context = { inputTokens: 100_000, expectedOutputTokens: 1_000, cacheHitRate: 0.2 }
  const route = (maxEstimatedUsd, counts = context, models = [candidate]) => decide('Extract IDs.', {
    models, context: { ...counts, budget: { maxEstimatedUsd } },
  })
  assert.equal(route(0.089).recommendation?.model, candidate.id)
  assert.equal(route(0.088999).policy.constraints.status, 'no_eligible_models')
  const zero = route(0, { inputTokens: 0, expectedOutputTokens: 0 })
  assert.equal(zero.recommendation?.model, candidate.id)
  assert.equal(zero.ranking[0].estimatedCostUsd.value, 0)
  const unpriced = route(1, context, [model('unpriced', { priceOut: undefined })])
  assert.equal(unpriced.policy.constraints.status, 'no_eligible_models')
  assert.match(unpriced.filteredOut[0].why, /报价/)
})

test('specific image sources and quantitative questions retain their routing signals', () => {
  const prompt = 'Extract the title from the screenshot.'
  assert.deepEqual(analyze(prompt).modalities, ['image'])
  assert.equal(analyze(prompt).taskType.value, 'extract')
  assert.equal(decide(prompt, { models: [model('text-only')] }).recommendation, null)
  assert.deepEqual(analyze('从截图中提取标题。').modalities, ['image'])
  assert.deepEqual(analyze('Extract the title from the screenshot metadata.').modalities, [])
  assert.deepEqual(analyze('Extract the video file names from these JSON rows.').modalities, [])
  assert.deepEqual(analyze(prompt, { inputTypes: ['text'] }).modalities, [])
  const profile = analyze('What is the total number of apples in 3 boxes of 4 each?')
  assert.equal(profile.taskType.value, 'reasoning')
  assert.equal(profile.effort.value, 'medium')
  assert.equal(analyze('What is the average?').taskType.value, 'knowledge')
  assert.equal(analyze('What is the price of a Pixel 9?').taskType.value, 'knowledge')
  assert.equal(analyze('What is the area of a circle with radius 4?').taskType.value, 'reasoning')
  assert.equal(analyze('Explain how to calculate the mean of 2 and 4.').taskType.value, 'knowledge')
})

test('effort-only HOLD retains the eligible pre-HOLD model and rebuilds its params', () => {
  const models = [model('pro'), model('flagship', { tier: 'flagship' })]
  const report = decide(heading, { models, preset: 'budget', context: { failureImpact: 'medium' } })
  assert.equal(rank(report.profile, models, 'budget').ranking[0].id, 'flagship')
  const { gate } = report.policy
  assert.equal(gate.action, 'raise_effort_only')
  assert.equal(gate.before.model, 'pro')
  assert.equal(gate.after.model, 'pro')
  assert.equal(gate.before.effort, 'low')
  assert.equal(gate.after.effort, 'medium')
  assert.equal(gate.tierRaised, false)
  assert.equal(gate.apiParamsChanged, true)
  assert.deepEqual(report.recommendation.apiParams, { reasoning_effort: 'medium' })
})

test('catalog validation rejects values that break ranking and isolates built-in copies', () => {
  assert.throws(() => decide(heading, { models: [model('good'), model('bad', { speedTps: 'fast' })] }), /speedTps/)
  assert.throws(() => rank(analyze(heading), [model('bad', { caps: { reasoning: '9' } })]), /caps/)
  assert.throws(() => decide(heading, { models: [model('same'), model('same')] }), /id/)
  assert.throws(() => decide(heading, { models: [model('bad', { tier: 'premium' })] }), /tier/)
  assert.throws(() => modelsFor('claud'), /profile/)
  assert.throws(() => decide(heading, { preset: 'cheap' }), /preset/)
  assert.equal(decide(heading, { profile: 'custom', models: [] }).recommendation, null)

  const copy = modelsFor('kimi')
  const { id, priceIn, caps } = structuredClone(copy[0])
  copy[0].priceIn = 0
  copy[0].caps.reasoning = 0
  const fresh = modelsFor('all').find(entry => entry.id === id)
  assert.equal(fresh.priceIn, priceIn)
  assert.deepEqual(fresh.caps, caps)
})

test('CLI and MCP reject the same invalid static selections and config shapes', async t => {
  const config = join(fixtureDir(t), 'router config.json')
  for (const [invalid, message] of [
    [[], /JSON object/], [{ profile: 'claud' }, /profile/], [{ preset: 'cheap' }, /preset/],
    [{ models: {} }, /models must be an array/], [{ models: [model('bad', { speedTps: 'fast' })] }, /speedTps/],
  ]) {
    writeFileSync(config, JSON.stringify(invalid))
    for (const args of [['router.mjs', 'models'], ['mcp-server.mjs']]) {
      const result = await runNode([...args, '--config', config])
      assert.equal(result.status, 1)
      assert.equal(result.stdout, '')
      assert.match(result.stderr, message)
    }
  }
  const invalidProfile = await runNode(['router.mjs', 'models', '--profile', 'claud'])
  const invalidPreset = await runNode(['router.mjs', 'decide', heading, '--preset', 'cheap'])
  const [mcpProfile, mcpPreset] = await mcp([
    JSON.stringify(call(1, 'list_models', { profile: 'claud' })),
    JSON.stringify(call(2, 'route_prompt', { prompt: heading, preset: 'cheap' })),
  ])
  for (const [cli, rpc] of [[invalidProfile, mcpProfile], [invalidPreset, mcpPreset]]) {
    assert.equal(cli.status, 1)
    assert.equal(rpc.error.code, -32602)
    assert.ok(cli.stderr.includes(rpc.error.message))
  }
})

test('CLI and MCP share custom catalogs, tool declarations and budget status', async t => {
  const dir = fixtureDir(t)
  const config = join(dir, 'router config.json')
  const contextFile = join(dir, 'task.json')
  const prompt = 'Extract IDs from the entire document.'
  const models = [model('tools', { tools: ['filesystem'] })]
  const context = { requiredTools: ['filesystem'], expectedOutputTokens: 10, budget: { maxEstimatedUsd: 0.01 } }
  writeFileSync(config, '\ufeff' + JSON.stringify({ profile: 'office', preset: 'budget', models }))
  writeFileSync(contextFile, '\ufeff' + JSON.stringify(context))
  const cli = jsonOutput(await runNode(['router.mjs', 'decide', '--config', config, '--context', contextFile, '--json'], { input: prompt }))
  const cliExplain = jsonOutput(await runNode(['router.mjs', 'explain', '--config', config, '--context', contextFile, prompt]))
  const [report, explain, list] = (await mcp([
    JSON.stringify(call(1, 'route_prompt', { prompt, context, profile: 'office' })),
    JSON.stringify(call(2, 'explain_route', { prompt, context })),
    JSON.stringify(call(3, 'list_models', { profile: 'office' })),
  ], { config })).map(toolResult)
  assert.deepEqual(report, cli)
  assert.deepEqual(explain, cliExplain)
  assert.deepEqual(explain.constraints, { status: 'incomplete', missingFields: ['context.inputTokens'] })
  assert.deepEqual(list[0].tools, models[0].tools)
})

test('explicit API protocols take precedence and default thinking is described accurately', () => {
  assert.deepEqual(apiParamsFor({ provider: 'openai', apiProtocol: 'openai-chat-effort', thinking: 'effort' }, 'medium'), {
    reasoning_effort: 'medium',
  })
  assert.deepEqual(apiParamsFor({ provider: 'openai', thinking: 'effort' }, 'medium'), { reasoning: { effort: 'medium' } })
  assert.deepEqual(apiParamsFor({ provider: 'gemini', apiProtocol: 'default', thinking: 'effort' }, 'high'), {})
  const report = decide(heading, { models: [model('default', { apiProtocol: 'default', thinking: 'binary' })] })
  assert.deepEqual(report.recommendation.apiParams, {})
  assert.match(report.recommendation.thinkingNote, /端点默认/)
})

test('feedback resolves event-time corrections with inclusive cutoff and separate preference updates', t => {
  const dir = fixtureDir(t)
  const base = join(dir, 'feedback.jsonl')
  const shard = join(dir, 'feedback-2026-02.jsonl')
  const route = routeEvent(1, '2026-02-01T12:00:00Z')
  const older = feedbackEvent(route, '2026-02-02T12:00:00Z', 'failure', { adopted: false })
  const later = feedbackEvent(route, '2026-02-03T12:00:00Z', 'success', { adopted: true })
  const legacy = feedbackEvent(route, undefined, 'failure')
  const preference = feedbackEvent(route, '2026-02-04T12:00:00Z', 'unknown', {
    actualModel: undefined, outcome: { status: 'unknown' }, adopted: false,
  })
  const anticipatory = feedbackEvent(route, '2026-02-01T11:59:00Z', 'success')
  writeFileSync(base, jsonl(route, preference, older, legacy, anticipatory))
  writeFileSync(shard, jsonl(later))
  const get = options => readFeedbackLog(base, options).feedback.get(route.routeId)
  assert.equal(get().execution.outcome.status, 'success')
  assert.equal(get().adopted, false)
  assert.equal(get({ until: '2026-02-03T20:00:00+08:00' }).adopted, true)
  assert.equal(get({ until: '2026-02-02T23:59:59Z' }).execution.outcome.status, 'failure')
  assert.equal(get({ until: route.timestamp }), undefined)
  const excluded = readFeedbackLog(base, { since: '2026-02-02T00:00:00Z' })
  assert.equal(excluded.routes.size, 0)
  assert.equal(excluded.orphaned, 0)
  assert.equal(readFeedbackLog(base).malformed, 1)
})

test('interrupted monthly rotation can be retried without duplicating committed rows', t => {
  const dir = fixtureDir(t)
  const base = join(dir, 'feedback.jsonl')
  const feb = join(dir, 'feedback-2026-02.jsonl')
  const mar = join(dir, 'feedback-2026-03.jsonl')
  const prior = routeEvent(1, '2026-02-01T12:00:00Z')
  const first = routeEvent(2, '2026-02-02T12:00:00Z')
  const next = routeEvent(3, '2026-03-01T12:00:00Z')
  writeFileSync(feb, JSON.stringify(prior)) // Legacy shard without a final newline.
  writeFileSync(base, jsonl(first, next))
  mkdirSync(mar)
  assert.throws(() => rotateFeedbackLog(base), /non-regular/)
  assert.equal(readFileSync(feb, 'utf8'), jsonl(prior, first))
  assert.equal(readFileSync(base, 'utf8'), jsonl(first, next))
  rmdirSync(mar)
  assert.equal(readFeedbackLog(base).malformed, 0)
  assert.deepEqual(rotateFeedbackLog(base), { rotated: 2, shards: [feb, mar] })
  assert.equal(readFileSync(feb, 'utf8'), jsonl(prior, first))
  assert.equal(readFileSync(mar, 'utf8'), jsonl(next))
  assert.equal(readFileSync(base, 'utf8'), '')
  assert.equal(readFeedbackLog(base).routes.size, 3)
  assert.deepEqual(rotateFeedbackLog(base), { rotated: 0, shards: [] })
  if (process.platform !== 'win32') assert.equal(statSync(feb).mode & 0o777, 0o600)
})

test('automatic calibration uses matched executions of the current policy only', t => {
  const dir = fixtureDir(t)
  const log = join(dir, 'feedback.jsonl')
  const start = '2026-01-01T12:00:00Z'
  const executed = '2026-01-02T12:00:00Z'
  const current = routeEvent(1, start)
  const previous = routeEvent(2, start, { policyVersion: 'previous-policy' })
  const unmatched = routeEvent(3, start, { recommendation: { model: 'other' } })
  const shadow = routeEvent(4, start, { mode: 'shadow' })
  writeFileSync(log, jsonl(
    current, previous, unmatched, shadow,
    feedbackEvent(current, executed, 'failure'), feedbackEvent(previous, executed, 'success'),
    feedbackEvent(unmatched, executed, 'success'), feedbackEvent(shadow, executed, 'success'),
  ))
  const probability = path => decide('Implement the parser.', {
    models: [model('fixture')], calibrationLogPath: path, minCalibrationSamples: 2,
  }).recommendation.successProbability
  assert.equal(buildCalibration(readFeedbackLog(log)).totalKnownExecutions, 3)
  assert.equal(probability(log).samples, 1)
  assert.equal(probability(log).status, 'insufficient_samples')
  assert.equal(probability(join(dir, 'missing.jsonl')).status, 'uncalibrated')
  assert.match(probability(dir).reason, /不可用/)

  const second = routeEvent(5, start)
  appendFileSync(log, jsonl(second, feedbackEvent(second, executed, 'success')))
  const calibrated = probability(log)
  assert.equal(calibrated.status, 'calibrated')
  assert.equal(calibrated.samples, 2)
  assert.equal(calibrated.successes, 1)
  assert.equal(calibrated.scope, 'historical_observation')
  assert.equal(calibrated.intervalMethod, 'normal_approximation')
})

test('partial retry aggregates and calibration threshold retain finite score adjustments', () => {
  const evaluate = (samples, successes) => evaluateCalibration({
    buckets: new Map([['code::fixture', { samples, successes, retriesCount: 1 }]]),
  }, 'code', 'fixture', 100)
  assert.equal(evaluate(19, 19).successProbability.status, 'insufficient_samples')
  for (const successes of [0, 20]) {
    const result = evaluate(20, successes)
    assert.equal(result.avgRetries, null)
    assert.ok(Number.isFinite(result.scoreDelta))
    const { value, lower95, upper95, intervalMethod } = result.successProbability
    assert.ok(0 <= lower95 && lower95 <= value && value <= upper95 && upper95 <= 1)
    assert.equal(intervalMethod, 'normal_approximation')
  }
})

test('replay hard constraints account for deprecation, cache pricing and equal budgets', () => {
  const candidate = model('cached', { priceInCached: 0.25, tools: ['web'] })
  const budget = { inputTokens: 100_000, outputTokens: 1_000, cacheHitRate: 0.2, maxEstimatedUsd: 0.089 }
  const hard = { budget, tools: ['web'], minContextTokens: 101_000 }
  assert.equal(passesHardConstraints(candidate, hard), true)
  assert.equal(passesHardConstraints({ ...candidate, deprecated: true }, hard), false)
  assert.equal(passesHardConstraints({ ...candidate, priceInCached: undefined }, hard), false)
  assert.equal(passesHardConstraints({ ...candidate, priceIn: undefined }, hard), false)
  assert.equal(passesHardConstraints(candidate, { ...hard, budget: { ...budget, maxEstimatedUsd: 0.088999 } }), false)
})

test('MCP ignores notifications and recovers from parse and request errors', async t => {
  const log = join(fixtureDir(t), 'feedback.jsonl')
  const frames = await mcp([
    JSON.stringify(request(undefined, 'ping')),
    JSON.stringify(call(undefined, 'route_prompt', { prompt: heading, record: true })),
    '{bad', '[]', JSON.stringify(request(null, 'ping')),
    JSON.stringify(request(1.5, 'ping')),
    JSON.stringify({ ...request('version', 'ping'), jsonrpc: '1.0' }),
    JSON.stringify(request(0, 'ping')),
  ], { log })
  assert.deepEqual(frames.map(frame => [frame.id, frame.error?.code]), [
    [null, -32700], [null, -32600], [null, -32600], [null, -32600], ['version', -32600], [0, undefined],
  ])
  assert.deepEqual(frames.at(-1).result, {})
  assert.equal(existsSync(log), false)
})

test('MCP registration preserves invalid array configs and merges an existing BOM config', async t => {
  const config = join(fixtureDir(t), 'mcp config.json')
  const register = () => runNode(['scripts/register-mcp.mjs', config, cwd])
  for (const invalid of ['[]', '{"mcpServers":[]}']) {
    writeFileSync(config, invalid)
    const result = await register()
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(readFileSync(config, 'utf8'), invalid)
  }
  const existing = { mcpServers: { fixture: { command: 'example' } }, keep: true }
  const original = '\ufeff' + JSON.stringify(existing)
  writeFileSync(config, original)
  const result = await register()
  assert.equal(result.status, 0, result.stderr)
  const saved = JSON.parse(readFileSync(config, 'utf8'))
  assert.deepEqual(saved.mcpServers.fixture, existing.mcpServers.fixture)
  assert.equal(saved.keep, true)
  assert.equal(saved.mcpServers['agent-model-router'].args[0], resolve(cwd, 'mcp-server.mjs'))
  assert.equal(readFileSync(config + '.bak', 'utf8'), original)
  assert.equal(existsSync(config + '.corrupt.bak'), false)
})

test('installer propagates registration failures and leaves skills untouched', async t => {
  const profile = fixtureDir(t)
  const config = join(profile, '.kimi-code', 'mcp.json')
  const skill = join(profile, '.claude', 'skills', 'model-router')
  const adjacent = join(skill, 'keep.txt')
  const skillFile = join(skill, 'SKILL.md')
  mkdirSync(join(profile, '.kimi-code'))
  mkdirSync(skill, { recursive: true })
  writeFileSync(adjacent, 'local file')
  const windows = process.platform === 'win32'
  const [shell, args] = windows ? ['powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', './install.ps1',
  ]] : ['bash', ['--noprofile', '--norc', './install.sh']]
  function install() {
    return runProcess(shell, args, {
      cwd, timeout: 15_000,
      env: {
        ...process.env, HOME: profile, USERPROFILE: profile, APPDATA: join(profile, 'roaming'),
        LOCALAPPDATA: join(profile, 'local'), XDG_CONFIG_HOME: join(profile, '.config'),
      },
    })
  }
  const invalid = '{"mcpServers":[]}'
  writeFileSync(config, invalid)
  assert.equal((await install()).status, 1)
  assert.equal(readFileSync(config, 'utf8'), invalid)
  assert.equal(existsSync(skillFile), false)

  const original = '\ufeff{"mcpServers":{"other":{"command":"local-tool"}}}'
  writeFileSync(config, original)
  const installed = await install()
  assert.equal(installed.status, 0, installed.stderr)
  assert.equal(readFileSync(config + '.bak', 'utf8'), original)
  const servers = JSON.parse(readFileSync(config, 'utf8')).mcpServers
  assert.equal(servers.other.command, 'local-tool')
  assert.equal(servers['agent-model-router'].command, 'node')
  assert.equal(readFileSync(adjacent, 'utf8'), 'local file')
  assert.equal(existsSync(skillFile), false)

  writeFileSync(skillFile, 'existing user skill')
  const repeated = await install()
  assert.equal(repeated.status, 0, repeated.stderr)
  assert.equal(readFileSync(adjacent, 'utf8'), 'local file')
  assert.equal(readFileSync(skillFile, 'utf8'), 'existing user skill')
})

test('CLI accepts option-like prompt text through stdin and after the argument separator', async () => {
  const prompt = '--format is the heading to translate.'
  const args = ['router.mjs', 'decide', '--json']
  const piped = jsonOutput(await runNode(args, { input: '\ufeff' + prompt }))
  const positional = jsonOutput(await runNode([...args, '--', prompt]))
  assert.deepEqual(piped, positional)
  assert.ok(piped.recommendation)
})
