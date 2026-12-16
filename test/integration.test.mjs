import assert from 'node:assert/strict'
import { runProcess } from '../test-support/exec.mjs'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { decide, modelsFor } from '../router.mjs'
import { readFeedbackLog, recordFeedback, recordRoute, rotateFeedbackLog } from '../lib/feedback.mjs'
import { executionSummary } from '../eval/evaluate.mjs'

const cwd = fileURLToPath(new URL('../', import.meta.url))

async function tempFiles(run) {
  const dir = mkdtempSync(join(tmpdir(), 'amr-test-'))
  const log = join(dir, 'feedback.jsonl')
  try {
    return await run({ dir, log })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function runNode(args, log, input = '') {
  return runProcess(process.execPath, args, {
    cwd, input, timeout: 8000, env: { ...process.env, AMR_FEEDBACK_LOG: log },
  })
}

function jsonOutput(processOutput) {
  assert.equal(processOutput.status, 0, processOutput.stderr)
  return JSON.parse(processOutput.stdout)
}

async function mcp(calls, log, extraArgs = []) {
  const result = await runNode(['mcp-server.mjs', ...extraArgs], log, calls.map(call => JSON.stringify({
    jsonrpc: '2.0', ...call,
  })).join('\n') + '\n')
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim().split(/\r?\n/).map(JSON.parse)
}

function call(id, name, args) {
  return { id, method: 'tools/call', params: { name, arguments: args } }
}

function toolResult(response) {
  assert.ok(response.result, JSON.stringify(response.error))
  return JSON.parse(response.result.content[0].text)
}

test('CLI supports prompt arguments, UTF-8 stdin, models, explain, stats and policy without writing by default', () => tempFiles(async ({ log }) => {
  const report = jsonOutput(await runNode(['router.mjs', 'decide', '翻译此文本成英语', '--json'], log))
  assert.equal(report.profile.taskType.value, 'translate')
  assert.equal(report.routeId, null)
  const piped = jsonOutput(await runNode(['router.mjs', 'decide', '--json'], log, '\ufeffExtract the ticket IDs.'))
  assert.equal(piped.profile.taskType.value, 'extract')
  assert.equal(jsonOutput(await runNode(['router.mjs', 'models', '--profile', 'claude'], log)).length, 4)
  assert.equal(jsonOutput(await runNode(['router.mjs', 'models', '--profile', 'us'], log)).length, 14)
  assert.equal(jsonOutput(await runNode(['router.mjs', 'models', '--profile', 'cn'], log)).length, 18)
  assert.equal(jsonOutput(await runNode(['router.mjs', 'models', '--profile', 'openai'], log)).length, 4)
  assert.equal(jsonOutput(await runNode(['router.mjs', 'models', '--profile', 'gemini'], log)).length, 3)
  const explained = jsonOutput(await runNode(['router.mjs', 'explain', '重构这个 Python 爬虫', '--profile', 'openai'], log))
  assert.equal(explained.taskSummary.primary, 'code')
  assert.equal(explained.winner.provider, 'openai')
  const stats = jsonOutput(await runNode(['router.mjs', 'stats'], log))
  assert.equal(stats.missing, true)
  const { status, stdout } = await runNode(['router.mjs', 'policy'], log)
  assert.equal(status, 0)
  assert.match(stdout, /HOLD/)
  assert.match(stdout, /rules-v3\.4\.0/)
  assert.equal(existsSync(log), false)
}))

test('CLI clients, connect --dry-run, --allowed-models and --session --lock work end-to-end', () => tempFiles(async ({ dir, log }) => {
  const rows = jsonOutput(await runNode(['router.mjs', 'clients', '--scope', 'project', '--project-dir', dir, '--json'], log))
  assert.equal(rows.length, 15)
  const preview = jsonOutput(await runNode([
    'router.mjs', 'connect', '--scope', 'project', '--project-dir', dir, '--clients', 'codex,antigravity', '--dry-run', '--json',
  ], log))
  assert.equal(preview.length, 2)
  for (const item of [...rows, ...preview]) assert.ok(item.configPath == null || item.configPath === '[local]')
  for (const text of [dir, cwd]) assert.ok(!JSON.stringify([rows, preview]).replace(/\\+/g, '/').includes(text.replaceAll('\\', '/')))
  const listing = await runNode(['scripts/register-mcp.mjs', '--list', '--scope', 'project', '--project-dir', dir, '--json'], log)
  assert.deepEqual(jsonOutput(listing), rows)
  assert.equal(preview[0].status, 'would_install')
  assert.equal(existsSync(join(dir, '.agents', 'mcp_config.json')), false)

  const lockFile = join(dir, 'locks.json')
  const first = jsonOutput(await runNode([
    'router.mjs', 'decide', '帮我重构这个 TypeScript 模块',
    '--allowed-models', 'gpt-5.3-codex,gemini-3.1-pro',
    '--session', 'cli-s1', '--lock', '--lock-file', lockFile, '--json',
  ], log))
  assert.equal(first.lock.status, 'pinned')
  assert.ok(['gpt-5.3-codex', 'gemini-3.1-pro'].includes(first.recommendation.clientModelId))

  const second = jsonOutput(await runNode([
    'router.mjs', 'decide', '顺便写几行注释',
    '--session', 'cli-s1', '--lock-file', lockFile, '--json',
  ], log))
  assert.equal(second.lock.status, 'locked')
  assert.equal(second.recommendation.clientModelId, first.recommendation.clientModelId)
}))

test('CLI accepts context files and reports missing or invalid files', () => tempFiles(async ({ log, dir }) => {
  const contextPath = join(dir, 'context.json')
  writeFileSync(contextPath, JSON.stringify({ goal: 'Extract the order IDs.', inputTokens: 50 }))
  const report = jsonOutput(await runNode(['router.mjs', 'decide', '--json', '--context', contextPath], log))
  assert.equal(report.profile.taskType.value, 'extract')
  assert.equal(report.profile.estTokensIn, 50)
  const bad = await runNode(['router.mjs', 'decide', 'test', '--context', join(dir, 'missing.json')], log)
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /--context/)
}))

test('Hook preserves protocol and fail-open behavior, including log and option errors', () => tempFiles(async ({ dir, log }) => {
  for (const input of ['{bad', '{"prompt":"hi"}', '{"prompt":"long enough","context":[]}']) {
    assert.deepEqual(jsonOutput(await runNode(['router.mjs', 'hook'], log, input)), {})
  }
  const prompt = JSON.stringify({ prompt: 'Can you help with this?' })
  const ordinary = jsonOutput(await runNode(['router.mjs', 'hook', '--profile', 'claude'], log, prompt))
  assert.equal(ordinary.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
  assert.match(ordinary.hookSpecificOutput.additionalContext, /lite → pro/)
  assert.equal(existsSync(log), false)
  const blocked = jsonOutput(await runNode(['router.mjs', 'hook', '--record'], dir, prompt))
  assert.match(blocked.hookSpecificOutput.additionalContext, /推荐模型/)
  const recorded = jsonOutput(await runNode(['router.mjs', 'hook', '--record'], log, prompt))
  assert.match(recorded.hookSpecificOutput.additionalContext, /routeId=[a-f0-9-]{36}/)
  assert.equal(readFeedbackLog(log).routes.size, 1)
  const structured = JSON.stringify({ context: { goal: 'Translate the header to Chinese.' } })
  assert.match(jsonOutput(await runNode(['router.mjs', 'hook'], log, structured)).hookSpecificOutput.additionalContext, /translate/)
  assert.deepEqual(jsonOutput(await runNode(['router.mjs', 'hook', '--config'], log, prompt)), {})
}))

test('MCP retains initialization and lists 11 tools including the session-gated live recommender', () => tempFiles(async ({ log }) => {
  const [init, tools, old, models, bad, optIn, explained, detected] = await mcp([
    { id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    call(3, 'route_prompt', { prompt: 'Review this PR.', profile: 'claude' }),
    call(4, 'list_models', { profile: 'claude' }),
    call(5, 'route_prompt', { prompt: 'Test', context: { inputTokens: -1 } }),
    call(6, 'route_prompt', { context: { goal: 'Extract IDs.' }, record: true }),
    call(7, 'explain_route', { prompt: 'Watch the video and transcribe audio.', profile: 'gemini' }),
    call(8, 'detect_clients', { scope: 'project', clients: ['codex', 'antigravity'] }),
  ], log)
  assert.equal(init.result.protocolVersion, '2024-11-05')
  assert.deepEqual(
    tools.result.tools.map(item => item.name),
    ['route_prompt', 'list_models', 'record_feedback', 'get_routing_stats', 'explain_route', 'detect_clients', 'pin_model', 'unlock_session',
      'live_recommender_session', 'recommend_models_live', 'sync_aa_models'],
  )
  assert.equal(toolResult(old).profile.taskType.value, 'code')
  assert.equal(toolResult(old).routeId, null)
  assert.equal(toolResult(models).length, 4)
  assert.equal(bad.error.code, -32602)
  const report = toolResult(optIn)
  assert.equal(report.profile.taskType.value, 'extract')
  assert.match(report.routeId, /^[a-f0-9-]{36}$/)

  const explainRes = toolResult(explained)
  assert.equal(explainRes.winner.provider, 'gemini')
  assert.ok(explainRes.candidates.length >= 2)

  const detectRes = toolResult(detected)
  assert.equal(detectRes.scope, 'project')
  assert.equal(detectRes.clients.length, 2)

  const [saved, statsRes] = await mcp([
    call(9, 'record_feedback', { routeId: report.routeId, adopted: true }),
    call(10, 'get_routing_stats', { days: 7 }),
  ], log)
  assert.equal(toolResult(saved).recorded, true)
  assert.equal(readFeedbackLog(log).feedback.get(report.routeId).execution, null)
  const stats = toolResult(statsRes)
  assert.equal(stats.totalRoutes, 1)
  assert.equal(stats.adoptionOnly, 1)
}))

test('MCP supports availableModels whitelist, session lock, pin_model and unlock_session', () => tempFiles(async ({ log }) => {
  const [, pinned, lockedTurn, manualPin, pinnedTurn, unlocked] = await mcp([
    { id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'Google Antigravity' } } },
    call(2, 'route_prompt', {
      prompt: '重构这个分布式缓存并写测试',
      availableModels: ['gemini-3.1-pro', 'claude-sonnet-4-6'],
      sessionId: 'ag-1',
      lock: true,
    }),
    call(3, 'route_prompt', { prompt: '把变量名改短一点', sessionId: 'ag-1', lock: true }),
    call(4, 'pin_model', { sessionId: 'ag-2', model: 'gpt-5.3-codex', effort: 'medium' }),
    call(5, 'route_prompt', { prompt: '修复单元测试', sessionId: 'ag-2' }),
    call(6, 'unlock_session', { sessionId: 'ag-2' }),
  ], log)

  const r1 = toolResult(pinned)
  const r2 = toolResult(lockedTurn)
  assert.equal(r1.lock.status, 'pinned')
  assert.equal(r2.lock.status, 'locked')
  assert.equal(r2.recommendation.clientModelId, r1.recommendation.clientModelId)
  assert.equal(toolResult(manualPin).pinned, true)
  assert.equal(toolResult(pinnedTurn).recommendation.clientModelId, 'gpt-5.3-codex')
  assert.equal(toolResult(pinnedTurn).recommendation.effort, 'medium')
  assert.equal(toolResult(unlocked).unlocked, true)
}))

test('MCP auto-infers default profile from initialize clientInfo and respects --profile / explicit override', () => tempFiles(async ({ log }) => {
  const [, autoCodex, overrideClaude, detectRes] = await mcp([
    { id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'codex-cli', version: '0.1.0' } } },
    call(2, 'route_prompt', { prompt: 'Refactor this TypeScript module with unit tests.' }),
    call(3, 'route_prompt', { prompt: 'Refactor this TypeScript module with unit tests.', profile: 'claude' }),
    call(4, 'detect_clients', { clients: ['codex'] }),
  ], log)
  assert.equal(toolResult(autoCodex).modelProfile, 'openai')
  assert.equal(toolResult(autoCodex).recommendation.provider, 'openai')
  assert.equal(toolResult(overrideClaude).modelProfile, 'claude')
  assert.equal(toolResult(overrideClaude).recommendation.provider, 'anthropic')
  assert.equal(toolResult(detectRes).currentClient, 'codex-cli')
  assert.equal(toolResult(detectRes).inferredClientProfile, 'openai')

  const [, pinned] = await mcp([
    { id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'codex-cli' } } },
    call(2, 'route_prompt', { prompt: 'Translate this sentence to English.' }),
  ], log, ['--profile', 'deepseek', '--client', 'codex'])
  assert.equal(toolResult(pinned).modelProfile, 'deepseek')
  assert.equal(toolResult(pinned).recommendation.provider, 'deepseek')
}))

test('MCP applies host model configuration to enforce required tools', () => tempFiles(async ({ dir, log }) => {
  const configPath = join(dir, 'router.json')
  writeFileSync(configPath, JSON.stringify({ models: [{ ...modelsFor().find(m => m.id === 'kimi-k2.8-preview'), tools: ['web'] }] }))
  const [res] = await mcp([call(1, 'route_prompt', {
    prompt: 'Fetch today’s exchange rate.', context: { requiredTools: ['web'] },
  })], log, ['--config', configPath])
  assert.equal(toolResult(res).recommendation.model, 'kimi-k2.8-preview')
}))

test('local feedback links routes, preserves metric provenance and drops private request fields', () => tempFiles(async ({ log }) => {
  const marker = 'private_task_material_123'
  const route = jsonOutput(await runNode(['router.mjs', 'decide', `Translate this: "${marker}"`, '--json', '--record'], log))
  assert.ok(route.routeId)
  const payload = {
    routeId: route.routeId,
    actualModel: route.recommendation.model,
    adopted: true,
    outcome: { status: 'success', criterion: { description: 'Translation validator passed', source: 'validator' } },
    metrics: {
      retries: { value: 0, kind: 'measured' },
      inputTokens: { value: 40, kind: 'estimated' },
      latencyMs: { value: 175, kind: 'measured' },
    },
    prompt: marker,
  }
  const ack = jsonOutput(await runNode(['router.mjs', 'feedback'], log, JSON.stringify(payload)))
  assert.equal(ack.policyVersion, route.policyVersion)
  const feedback = readFeedbackLog(log).feedback.get(route.routeId)
  assert.deepEqual(feedback.execution.metrics.inputTokens, { value: 40, kind: 'estimated' })
  assert.deepEqual(feedback.execution.metrics.costUsd, { value: null, kind: 'missing' })
  assert.equal(feedback.execution.outcome.criterion.source, 'validator')
  assert.equal(readFileSync(log, 'utf8').includes(marker), false)
}))

test('feedback monthly rotation and time-window reading aggregate shards cleanly', () => tempFiles(({ log }) => {
  const r1 = recordRoute(decide('Translate this heading.'), { logPath: log, entrypoint: 'cli' })
  recordFeedback({
    routeId: r1.routeId,
    actualModel: r1.recommendation.model,
    outcome: { status: 'success', criterion: { description: 'ok', source: 'test' } },
  }, log)
  const rotated = rotateFeedbackLog(log)
  assert.equal(rotated.rotated, 2)
  assert.equal(rotated.shards.length, 1)
  assert.equal(readFileSync(log, 'utf8'), '')

  const r2 = recordRoute(decide('Extract IDs.'), { logPath: log, entrypoint: 'cli', rotate: 'monthly' })
  assert.ok(r2.routeId)
  const loaded = readFeedbackLog(log)
  assert.equal(loaded.routes.size, 2)
  assert.equal(loaded.feedback.size, 1)

  const future = readFeedbackLog(log, { since: '2099-01-01T00:00:00Z' })
  assert.equal(future.routes.size, 0)
}))

test('feedback rejects unknown routes, missing success criteria and malformed metrics', () => tempFiles(({ log }) => {
  const report = recordRoute(decide('Translate the title.'), { logPath: log, entrypoint: 'cli' })
  const { routeId } = report
  const actualModel = report.recommendation.model
  assert.throws(() => recordFeedback({ routeId, actualModel, outcome: { status: 'success' } }, log), /criterion/)
  assert.throws(() => recordFeedback({ routeId, outcome: { status: 'failure', criterion: { description: 'test', source: 'test' } } }, log), /actualModel/)
  assert.throws(() => recordFeedback({ routeId, actualModel, metrics: { retries: { value: 1.5, kind: 'measured' } } }, log), /integer/)
  assert.throws(() => recordFeedback({ routeId, actualModel, outcome: { status: null } }, log), /status/)
  assert.throws(() => recordFeedback({ routeId: '12345678-1234-5678-90ab-1234567890ab', adopted: false }, log), /not found/)
  assert.equal(readFeedbackLog(log).feedback.size, 0)
}))

test('feedback CLI keeps malformed input out of diagnostics', () => tempFiles(async ({ log }) => {
  const sample = 'local-only-feedback-example'
  const result = await runNode(['router.mjs', 'feedback'], log, '{ "outcome": ' + sample)
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr.trim(), '[model-router] Unable to read valid feedback JSON')
  assert.equal(existsSync(log), false)
}))

test('shadow mode records only the route ID on stdout and fails visibly if writing is impossible', () => tempFiles(async ({ dir, log }) => {
  const shadow = await runNode(['router.mjs', 'decide', 'Translate this title.', '--shadow'], log)
  assert.equal(shadow.status, 0)
  assert.match(shadow.stdout, /^\[shadow\] 已记录 routeId=[a-f0-9-]{36}/)
  assert.doesNotMatch(shadow.stdout, /kimi/i)
  const route = [...readFeedbackLog(log).routes.values()][0]
  assert.equal(route.mode, 'shadow')
  const failed = await runNode(['router.mjs', 'decide', 'Translate this title.', '--shadow'], dir)
  assert.equal(failed.status, 1)
  assert.equal(failed.stdout, '')
  const ordinary = jsonOutput(await runNode(['router.mjs', 'decide', 'Translate this title.', '--record', '--json'], dir))
  assert.equal(ordinary.recording.status, 'failed')
  assert.equal(ordinary.routeId, null)
  assert.ok(ordinary.recommendation)
}))

test('execution aggregation counts matched runs only and ignores estimated costs', () => tempFiles(async ({ log }) => {
  const report = decide('Translate a subject line.')
  function route(mode, policyVersion) {
    return recordRoute({ ...report, policyVersion }, { mode, entrypoint: 'cli', logPath: log }).routeId
  }
  function execution(routeId, status, ms, cost, actualModel = report.recommendation.model) {
    recordFeedback({
      routeId, actualModel, outcome: { status, criterion: { description: 'Expected translated title', source: 'test' } },
      metrics: { latencyMs: { value: ms, kind: 'measured' }, costUsd: cost },
    }, log)
  }
  const first = route('recommendation', 'previous-test-policy')
  const second = route('recommendation', report.policyVersion)
  const third = route('recommendation', report.policyVersion)
  execution(first, 'failure', 90, { value: 0.2, kind: 'measured' })
  execution(second, 'success', 50, { value: 0.1, kind: 'measured' })
  execution(third, 'failure', 110, { value: 0.4, kind: 'estimated' })
  execution(second, 'success', 50, { value: 0.1, kind: 'measured' }) // retried submission
  recordFeedback({ routeId: second, adopted: true }, log)
  recordFeedback({ routeId: route('recommendation', report.policyVersion), adopted: true }, log)
  execution(route('shadow', report.policyVersion), 'success', 9999, { value: 10, kind: 'measured' })
  execution(route('recommendation', report.policyVersion), 'success', 9999, { value: 10, kind: 'measured' }, 'other-model')

  const summary = executionSummary(readFeedbackLog(log))
  assert.equal(summary.policies.length, 2)
  assert.deepEqual(summary.policies[1], {
    version: report.policyVersion, executions: 2, successCount: 1, knownCount: 2,
    averageCostUsd: 0.1, costCount: 1, latencyP50: 50, latencyP95: 110, latencyCount: 2,
  })
  assert.equal(summary.shadowRoutes, 1)
  assert.equal(summary.adoptionOnly, 1)
  assert.equal(summary.unmatchedExecutions, 1)
  const replay = await runNode(['eval/replay.mjs', '--split', 'tuning', '--feedback', log], log)
  assert.equal(replay.status, 0, replay.stderr)
  assert.match(replay.stdout, /previous-test-policy/)
  assert.match(replay.stdout, /50 \/ 110/)
}))

test('replay reports malformed or orphaned events and rejects a missing explicit log', () => tempFiles(async ({ log }) => {
  const args = ['eval/replay.mjs', '--split', 'tuning', '--feedback', log]
  const missing = await runNode(args, log)
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /does not exist/)
  appendFileSync(log, 'invalid json\n' + JSON.stringify({
    schemaVersion: 1, event: 'feedback', routeId: '12345678-1234-5678-90ab-1234567890ab',
  }) + '\n')
  recordRoute(decide('Extract order IDs.'), { logPath: log, entrypoint: 'cli' })
  const report = await runNode(args, log)
  assert.equal(report.status, 0, report.stderr)
  assert.match(report.stdout, /1 条无效记录、1 条未关联反馈/)
}))

test('feedback redacts free-text criterion description, enforces POSIX 0600, and associates mixed base+shard logs', () => tempFiles(({ log }) => {
  const secretPhrase = 'sensitive_criterion_text_98765'
  const r1 = recordRoute(decide('Translate this line.'), { logPath: log, entrypoint: 'cli' })
  const ack = recordFeedback({
    routeId: r1.routeId,
    actualModel: r1.recommendation.model,
    outcome: { status: 'success', criterion: { description: secretPhrase, source: 'validator' } },
  }, log, { rotate: 'monthly' })
  assert.equal(ack.recorded, true)

  const loaded = readFeedbackLog(log)
  assert.equal(loaded.routes.size, 1)
  assert.equal(loaded.feedback.size, 1)
  assert.equal(loaded.orphaned, 0)
  assert.equal(loaded.feedback.get(r1.routeId).execution.outcome.criterion.description, '[redacted]')
  assert.equal(readFileSync(log, 'utf8').includes(secretPhrase), false)
}))

test('MCP rejects invalid profile/preset/cursor with -32602 and fails open when calibration log is unreadable', () => tempFiles(async ({ dir, log }) => {
  const [badProf, badPreset, badCursor, calFailOpen, ping] = await mcp([
    call(1, 'route_prompt', { prompt: 'Translate this.', profile: 'invalid-prof' }),
    call(2, 'route_prompt', { prompt: 'Translate this.', preset: 'invalid-preset' }),
    { id: 3, method: 'tools/list', params: { cursor: 'abc' } },
    call(4, 'route_prompt', { prompt: 'Translate this.', calibrate: true }),
    { id: 5, method: 'ping' },
  ], dir)
  assert.equal(badProf.error.code, -32602)
  assert.equal(badPreset.error.code, -32602)
  assert.equal(badCursor.error.code, -32602)
  assert.equal(toolResult(calFailOpen).recommendation.scoreKind, 'heuristic')
  assert.deepEqual(ping.result, {})
}))
