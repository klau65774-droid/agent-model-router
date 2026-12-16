import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { LiveSessions } from '../lib/mcp-live-session.mjs'
import { sessionKey } from '../lib/session-lock.mjs'
import { CORE_DIMENSIONS } from '../lib/aa-merger.mjs'
import { runProcess } from '../test-support/exec.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const control = 'live_recommender_session'
const recommend = 'recommend_models_live'
const sync = 'sync_aa_models'
const enable = { action: 'enable', confirmUserRequest: true }
const prompt = 'Review this code'
const marker = 'SECRET_MARKER'

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'amr-live-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

async function mock(t, handler) {
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(handler(req, res, raw && JSON.parse(raw))))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections?.()
  })
  return 'http://127.0.0.1:' + server.address().port
}

// Interactive stdio checks each frame before proceeding, including during child startup/shutdown.
function mcp(t, dir, env = {}, preload = [], args = []) {
  const child = spawn(process.execPath, [...preload, 'mcp-server.mjs', ...args], {
    cwd: root, windowsHide: true, shell: false, stdio: 'pipe',
    env: {
      ...process.env, HOME: dir, USERPROFILE: dir, AMR_FEEDBACK_LOG: join(dir, 'log.jsonl'),
      AA_API_KEY: '', AA_CUSTOM_AUTH: '', AA_CUSTOM_API_KEY: '', AA_CUSTOM_URL: '', AA_API_BASE_URL: '',
      AMR_NEURAL_URL: '', AMR_NEURAL_ARTIFACTS_DIR: dir, AMR_PYTHON_BIN: join(dir, 'absent'),
      AMR_AA_CACHE_PATH: join(dir, 'cache.json'), ...env,
    },
  })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let stderr = '', output = '', id = 0
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30000)
  async function end() {
    child.stdin.end()
    const [status] = await closed
    clearTimeout(timeout)
    assert.equal(status, 0, stderr)
    assert.equal((await lines.next()).done, true, 'unexpected stdout after last response')
    assert.equal(stderr, '')
    for (const text of [dir, root, marker, 'opaqueKey999', 'abcPrivate987', 'sensitiveQuery123', 'child noise']) {
      assert.ok(!output.replace(/\\+/g, '/').includes(text.replaceAll('\\', '/')), 'private output')
    }
  }
  t.after(end)
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
    const line = await lines.next()
    assert.equal(line.done, false, stderr)
    output += line.value
    const frame = JSON.parse(line.value)
    assert.equal(frame.jsonrpc, '2.0')
    assert.equal(frame.id, id)
    return frame
  }
  const call = (name, args = {}) => rpc('tools/call', { name, arguments: args })
  async function tool(name, args) {
    const frame = await call(name, args)
    assert.ok(frame.result, JSON.stringify(frame.error))
    return JSON.parse(frame.result.content[0].text)
  }
  return { rpc, call, tool, end }
}

function denied(result, id = 'default') {
  assert.deepEqual(result, {
    ok: false, enabled: false, code: 'SESSION_FEATURE_DISABLED', sessionId: sessionKey(id),
    message: '该会话尚未开启实时五维模型推荐功能。仅当用户在当前会话明确要求开启时，才可调用 live_recommender_session(action="enable", confirmUserRequest=true)。',
  })
}

test('default gate and all eight legacy tools leave AA cache and HTTP endpoints untouched', async t => {
  const dir = temporary(t)
  let aa = 0, neural = 0
  const { rpc, tool } = mcp(t, dir, {
    AA_CUSTOM_URL: await mock(t, () => { aa++; return [] }),
    AMR_NEURAL_URL: await mock(t, () => { neural++; return {} }),
  })
  await rpc('initialize', {})
  const tools = (await rpc('tools/list')).result.tools
  assert.equal(tools.length, 11)
  assert.equal((await tool(control)).enabled, false)
  denied(await tool(recommend))
  denied(await tool(recommend, { prompt, refresh: true }))
  denied(await tool(sync))
  denied(await tool(sync, { action: 'sync' }))
  const route = await tool('route_prompt', { prompt, record: true })
  await tool('record_feedback', { routeId: route.routeId, adopted: true })
  await tool('list_models')
  await tool('get_routing_stats')
  await tool('explain_route', { prompt })
  await tool('detect_clients', { scope: 'project', clients: ['codex'] })
  await tool('pin_model', { model: 'gpt-6-luna' })
  await tool('unlock_session', { sessionId: 'default' })
  denied(await tool(recommend, { prompt }))
  assert.equal((await tool(control, enable)).enabled, true)
  assert.equal((await tool(control)).enabled, true)
  await tool('route_prompt', { prompt })
  await tool('list_models')
  assert.deepEqual([aa, neural, existsSync(join(dir, 'cache.json'))], [0, 0, false])
})

test('strict boolean consent, closed schemas, numeric bounds and URL errors map to -32602 without echo', async t => {
  const dir = temporary(t)
  const { call, tool } = mcp(t, dir)
  for (const confirmUserRequest of [undefined, false, null, 1, 'true']) {
    const { error } = await call(control, { ...enable, confirmUserRequest })
    assert.equal(error.code, -32602)
    assert.equal(error.message, 'confirmUserRequest must be true and set only when the user explicitly requests enabling live recommender in this session')
  }
  for (const bad of [
    { neuralMode: 'external' }, { neuralMode: 'unknown' }, { neuralUrl: 'https://example.org/' + marker },
    { neuralUrl: 'http://localhost.example.org' }, { neuralUrl: 'http://127.1' }, { neuralUrl: 'http://[::2]' },
    { neuralUrl: 'http://localhost@remote.test' }, { neuralUrl: 'file:///tmp/score' },
    { aaUrl: 'file://' + dir }, { aaUrl: 'invalid?' + marker }, { aaUrl: 'http://user:pass@localhost' },
    { apiKey: marker }, { authHeader: marker }, { [marker]: dir }, { warmupNeural: 1 },
    { neuralWeight: 1.1 }, { sessionId: '  ' }, { aaChannel: 'ftp' },
  ]) assert.equal((await call(control, { ...enable, ...bad })).error.code, -32602)
  denied(await tool(recommend, { prompt }))
  for (const neuralUrl of ['http://localhost:8789', 'https://[::1]:8790']) {
    assert.ok((await tool(control, { ...enable, neuralUrl })).enabled)
  }
  for (const bad of [
    { prompt: ' ' }, { preferences: { apiKey: marker } }, { preferences: { providers: [dir] } },
    { availableModels: [] }, { availableModels: [''] }, { topK: 21 }, { maxPerFamily: 1.5 },
    { neuralWeight: -1 }, { refresh: 'true' }, { useNeural: 0 }, { token: marker },
  ]) assert.equal((await call(recommend, { prompt, ...bad })).error.code, -32602)
  for (const bad of [{ limit: 101 }, { limit: 0 }, { region: 'xx' }, { channel: 'offline' }, { action: 'save' }]) {
    assert.equal((await call(sync, bad)).error.code, -32602)
  }
  const invalid = mcp(t, dir, { AMR_NEURAL_URL: 'http://remote.invalid/' + marker })
  assert.equal((await invalid.call(control, enable)).error.code, -32602)
  denied(await invalid.tool(sync))
})

test('session isolation, fresh cache, refresh, strict normalized whitelist before scoring and private outputs', async t => {
  const dir = temporary(t)
  let requests = 0
  const scores = []
  const aa = await mock(t, req => {
    requests++
    assert.equal(req.headers.authorization, undefined)
    assert.equal(req.headers['x-api-key'], undefined)
    return { data: [
      { slug: 'mock-model', name: 'Mock Model', creator: 'OpenAI', effort: 'high', intelligenceIndex: 95,
        licensing: dir, parameters: { key: marker }, releaseDate: dir },
      { slug: 'other-model', creator: 'DeepSeek', name: 'sensitiveQuery123', intelligenceIndex: 95 },
      { slug: 'sensitiveQuery123', name: marker },
    ], tier: marker }
  })
  const neural = await mock(t, (req, res, body) => {
    assert.equal(req.url, '/v1/score')
    scores.push(body)
    return { scores: body.candidates.map((_, i) => i), predictedTask: dir, modelVersion: marker, dimensionGates: { [marker]: dir } }
  })
  const { tool } = mcp(t, dir, { AA_CUSTOM_AUTH: 'opaqueKey999', AA_CUSTOM_API_KEY: 'abcPrivate987' })
  const a = { sessionId: 'sess-a' }, b = { sessionId: 'sess-b' }
  const opened = await tool(control, { ...enable, sessionId: ' sess-a ', aaChannel: 'custom-url',
    aaUrl: aa + '/feed?token=SECRET_MARKER&key=sensitiveQuery123', neuralMode: 'external', neuralUrl: neural })
  assert.equal(opened.configuredHost, new URL(aa).host)
  assert.equal(opened.sessionId, sessionKey(a.sessionId))
  assert.equal(requests, 0)
  assert.equal((await tool(sync, { ...a, action: 'sync' })).ok, true)
  const list = await tool(sync, { ...a, liveOnly: true, provider: 'openai', region: 'us', limit: 1 })
  assert.equal(list.models.length, 1)
  assert.equal(list.models[0].candidateId, 'mock-model@high')
  assert.equal((await tool(sync, { ...a, liveOnly: true })).total, 2)
  const result = await tool(recommend, { ...a, prompt, availableModels: ['OpenAI/mock_model-latest'], neuralWeight: 0.4 })
  assert.equal(result.engine, 'hybrid-5dim-cross-attention')
  assert.equal(result.neuralStatus.blendWeight, 0.4)
  assert.equal(result.dataSource.syncSource, 'cache-fresh')
  assert.deepEqual(result.coreDimensions, CORE_DIMENSIONS)
  assert.equal(result.poolStats.totalCandidates, 1)
  assert.ok(result.safetyFloor.applied > 0 && result.preferences && result.profile)
  assert.deepEqual(result.recommendations.map(r => r.modelId), ['mock-model'])
  assert.deepEqual(scores[0].candidates.map(c => c.candidateId), ['mock-model@high'])
  assert.equal(scores[0].candidates[0].features.length, 26)
  denied(await tool(sync, { ...b, action: 'sync' }), b.sessionId)
  denied(await tool(recommend, { ...b, prompt }), b.sessionId)
  assert.equal((await tool(control, b)).enabled, false)
  assert.deepEqual([requests, scores.length], [1, 1])
  const empty = await tool(recommend, { ...a, prompt, availableModels: ['not-a-match'] })
  assert.deepEqual(empty.recommendations, [])
  assert.equal(empty.poolStats.eligibleCandidates, 0)
  const refreshed = await tool(recommend, { ...a, prompt, availableModels: ['mock-model@high'], refresh: true, useNeural: false })
  assert.equal(refreshed.engine, 'deterministic-5dim')
  assert.equal(refreshed.recommendations.length, 1)
  await tool(control, { ...enable, ...b, aaChannel: 'offline', neuralMode: 'off' })
  await tool(control, { ...a, action: 'disable' })
  denied(await tool(recommend, { ...a, prompt }), a.sessionId)
  denied(await tool(sync, a), a.sessionId)
  assert.equal((await tool(sync, { ...b, action: 'sync', channel: 'custom-url' })).code, 'OFFLINE_MODE')
  assert.equal((await tool(recommend, { ...b, prompt, refresh: true })).engine, 'deterministic-5dim')
  assert.deepEqual([requests, scores.length], [2, 1])
  assert.equal(existsSync(join(dir, 'cache.json')), false)
})

test('neural explanations preserve only validated gates, tasks and efforts in recommendations and status', async t => {
  const dir = temporary(t)
  const gates = { specs: 0, intelligence: 1, performance: 0.2, economics: 0.3, safetyReliability: 0.5 }
  const prediction = { dimensionGates: { ...gates, [marker]: dir }, predictedTask: 'code', predictedEffort: 'high' }
  const neuralUrl = await mock(t, (req, res, body) => ({
    scores: body.candidates.map(() => 1), ...prediction, modelVersion: marker, [dir]: marker,
  }))
  const { tool } = mcp(t, dir)
  await tool(control, { ...enable, aaChannel: 'offline', neuralUrl })
  const { neuralStatus } = await tool(recommend, { prompt })
  assert.equal(neuralStatus.active, true)
  assert.deepEqual(neuralStatus.learnedDimensionGates, gates)
  assert.equal(neuralStatus.predictedTask, 'code')
  assert.equal(neuralStatus.predictedEffort, 'high')
  assert.ok(!Object.hasOwn(neuralStatus, 'modelVersion'))
  assert.deepEqual((await tool(control)).neuralStatus, neuralStatus)

  prediction.predictedTask = dir
  prediction.predictedEffort = marker
  for (const specs of [undefined, '0.5', null, false, -0.01, 1.01]) {
    prediction.dimensionGates = { ...gates, specs }
    const status = (await tool(recommend, { prompt })).neuralStatus
    assert.equal(status.active, true)
    assert.equal(status.learnedDimensionGates, null)
    assert.equal(status.predictedTask, null)
    assert.equal(status.predictedEffort, null)
    assert.deepEqual((await tool(control)).neuralStatus, status)
  }
  prediction.dimensionGates = gates
  prediction.predictedTask = 'Code'
  prediction.predictedEffort = 'xhigh'
  const mixed = (await tool(recommend, { prompt })).neuralStatus
  assert.deepEqual(mixed.learnedDimensionGates, gates)
  assert.equal(mixed.predictedTask, null)
  assert.equal(mixed.predictedEffort, null)
})

test('MCP --config supplies a sanitized local pool and overridable default model whitelist', async t => {
  const dir = temporary(t)
  const config = join(dir, 'custom.json')
  writeFileSync(config, JSON.stringify({
    models: [
      { id: 'private-a', apiModel: 'endpoint-a', provider: 'openai', tier: 'pro', name: dir, note: marker,
        region: marker, effortDefault: dir, caps: { coding: 9, [marker]: 1 }, extra: dir },
      { id: 'private-b', apiModel: 'endpoint-b', provider: 'openai', tier: 'flagship', name: marker },
    ],
    availableModels: ['OpenAI/endpoint_a'],
  }))
  const { tool } = mcp(t, dir, {}, [], ['--config', config])
  await tool(control, { ...enable, aaChannel: 'offline', neuralMode: 'off' })
  const list = await tool(sync)
  assert.deepEqual(list.models.map(c => c.baseModelId), ['private-a', 'private-b'])
  assert.equal(list.models[0].name, 'private-a')
  const result = await tool(recommend, { prompt })
  assert.equal(result.poolStats.totalCandidates, 1)
  assert.deepEqual(result.recommendations.map(r => r.modelId), ['private-a'])
  const explicit = await tool(recommend, { prompt, availableModels: ['private-b'] })
  assert.deepEqual(explicit.recommendations.map(r => r.modelId), ['private-b'])
  assert.deepEqual((await tool(recommend, { prompt, availableModels: ['gpt-6-luna'] })).recommendations, [])
})

test('auto uses the configured loopback service, explicit warmup probes only health and stale AA is refreshed once', async t => {
  const dir = temporary(t)
  const requests = []
  const url = await mock(t, (req, res, body) => {
    requests.push(req.url)
    if (req.url === '/health') return { ok: true, endpoint: dir, error: marker }
    if (req.url === '/v1/score') return { scores: body.candidates.map(() => 0.5) }
    return [{ slug: 'model-new', intelligenceIndex: 97 }]
  })
  writeFileSync(join(dir, 'cache.json'), JSON.stringify({ fetchedAt: '2000-01-01', models: [] }))
  const { tool } = mcp(t, dir, { AA_CUSTOM_URL: url + '/aa', AMR_NEURAL_URL: url })
  const opened = await tool(control, { ...enable, warmupNeural: true, neuralWeight: 0.35 })
  assert.equal(opened.neuralStatus.active, true)
  assert.equal((await tool(control)).neuralStatus.active, true)
  assert.deepEqual(requests, ['/health'])
  const result = await tool(recommend, { prompt })
  assert.equal(result.neuralStatus.blendWeight, 0.35)
  assert.equal(result.dataSource.liveAACount, 1)
  assert.equal((await tool(sync, { limit: 2 })).models.length, 2)
  await tool(control, { ...enable, neuralMode: 'off', warmupNeural: true })
  assert.equal((await tool(recommend, { prompt })).engine, 'deterministic-5dim')
  assert.deepEqual(requests, ['/health', '/aa', '/v1/score'])
})

test('host channels use their own credentials, cache is reusable, session opt-in is not', async t => {
  const dir = temporary(t)
  const requests = []
  const url = await mock(t, req => {
    requests.push([req.url, req.headers['x-api-key'], req.headers.authorization])
    return [{ slug: 'test-model', name: req.headers['x-api-key'], intelligenceIndex: 92 }]
  })
  const env = { AA_CUSTOM_URL: url + '/custom', AA_CUSTOM_AUTH: 'abcPrivate987',
    AA_API_BASE_URL: url, AA_API_KEY: 'opaqueKey999' }
  const first = mcp(t, dir, env)
  await first.tool(control, { ...enable, neuralMode: 'off' })
  const list = await first.tool(sync, { liveOnly: true })
  assert.equal(list.total, 1)
  assert.equal((await first.tool(sync, { action: 'sync', channel: 'official-v2' })).source, 'official-v2')
  assert.ok(existsSync(join(dir, 'cache.json')))
  await first.end()
  const second = mcp(t, dir, env)
  denied(await second.tool(sync))
  await second.tool(control, { ...enable, neuralMode: 'off' })
  assert.equal((await second.tool(sync)).dataSource.syncSource, 'cache-fresh')
  assert.deepEqual(requests, [['/custom', undefined, 'abcPrivate987'], ['/language/models', 'opaqueKey999', undefined]])
})

test('no prompt or credentials follow redirects, failed scoring degrades cleanly', async t => {
  const dir = temporary(t)
  let hits = 0
  const sink = await mock(t, () => { hits++; return [] })
  const redirect = await mock(t, (req, res) => {
    res.writeHead(307, { location: sink })
    return {}
  })
  const { tool } = mcp(t, dir, { AMR_NEURAL_URL: redirect, AA_CUSTOM_URL: redirect, AA_CUSTOM_AUTH: 'opaqueKey999' })
  await tool(control, enable)
  assert.equal((await tool(sync, { action: 'sync' })).code, 'AA_SYNC_FAILED')
  const result = await tool(recommend, { prompt })
  assert.equal(result.engine, 'deterministic-5dim')
  assert.equal(result.neuralStatus.active, false)
  assert.equal(hits, 0)
})

test('manager instances are isolated, normalize IDs and reject invalid whitelists without fallback', async () => {
  const manager = new LiveSessions()
  const offline = { ...enable, aaChannel: 'offline', neuralMode: 'off' }
  await manager.call(control, offline)
  denied(await new LiveSessions().call(sync, {}))
  const result = await manager.call(recommend, { sessionId: ' default ', prompt, topK: 1,
    preferences: { preset: 'quality', providers: ['openai'] }, availableModels: ['OpenAI/gpt_6_luna'] })
  assert.equal(result.preferences.preset, 'quality')
  assert.equal(result.recommendations[0].modelId, 'gpt-6-luna')
  assert.equal(result.neuralStatus.reason, 'off')
  const api = await manager.call(recommend, { prompt, availableModels: ['deepseek-flash'] })
  assert.deepEqual(api.recommendations.map(c => c.modelId), ['deepseek-v4.1-flash'])
  await assert.rejects(manager.call(recommend, { prompt, availableModels: ['../bad'] }), TypeError)
  await manager.close()
  denied(await manager.call(sync, {}))
})

function artifacts(dir) {
  for (const name of ['router_5dim_cross_attn.onnx', 'encoder_e5_small_int8.onnx', 'tokenizer.json']) {
    writeFileSync(join(dir, name), 'mock')
  }
}

test('missing artifacts and missing Python both fail safely without breaking stdio', async t => {
  const dir = temporary(t)
  const { tool } = mcp(t, dir)
  await tool(control, { ...enable, neuralMode: 'local-onnx', aaChannel: 'offline' })
  const missing = await tool(recommend, { prompt })
  assert.equal(missing.neuralStatus.reason, 'artifacts_missing')
  artifacts(dir)
  const failed = await tool(recommend, { prompt })
  assert.equal(failed.neuralStatus.reason, 'neural_start_failed')
  assert.equal(failed.engine, 'deterministic-5dim')
  assert.ok((await tool(control)).enabled)
})

// Replace only the interpreter in a real MCP process. Exercise real spawn, stdio,
// HTTP, PID reuse and termination on Windows and POSIX without requiring Python.
function fakeSidecar(dir) {
  artifacts(dir)
  const log = join(dir, 'pids')
  const preload = join(dir, 'substitute.cjs')
  const fake = join(dir, 'mock.cjs')
  writeFileSync(preload, [
    "const cp = require('node:child_process'), original = cp.spawn",
    "const assert = require('node:assert/strict')",
    "cp.spawn = (bin, args, opts) => {",
    "  assert.equal(bin, 'fake-python')",
    "  assert.equal(args[0], '-B')",
    "  assert.ok(args[1].endsWith('infer_server.py'))",
    "  assert.deepEqual(args.slice(2,5), ['--host','127.0.0.1','--port'])",
    "  assert.deepEqual(args.slice(6), ['--artifacts-dir', __dirname])",
    "  assert.deepEqual(opts.stdio, ['ignore','ignore','pipe'])",
    "  assert.equal(opts.windowsHide, true)",
    "  assert.equal(opts.shell, false)",
    "  assert.equal(opts.env.AA_API_KEY, undefined)",
    "  return original(process.execPath, [require('node:path').join(__dirname,'mock.cjs'), args[5]], opts)",
    "}",
    "require('node:module').syncBuiltinESMExports()",
  ].join('\n'))
  writeFileSync(fake, [
    "require('node:fs').appendFileSync(require('node:path').join(__dirname,'pids'), process.pid + '\\n')",
    "console.log('child noise')",
    "console.error('child noise', __dirname)",
    "require('node:http').createServer(async (req,res) => {",
    "  let raw = ''; for await (const chunk of req) raw += chunk",
    "  const data = req.url === '/health' ? {ok:true} : {scores:JSON.parse(raw).candidates.map(() => 1)}",
    "  res.end(JSON.stringify(data))",
    "}).listen(Number(process.argv[2]), '127.0.0.1')",
    "setTimeout(() => process.exit(1), 25000).unref()",
  ].join('\n'))
  const pids = () => readFileSync(log, 'utf8').trim().split(/\s+/).map(Number)
  return { pids, log, preload: ['--require', preload], env: { AMR_PYTHON_BIN: 'fake-python', AA_API_KEY: 'opaqueKey999' } }
}

test('concurrent library warmups and recommendations share a single managed startup', async t => {
  const dir = temporary(t)
  const { pids, env, preload } = fakeSidecar(dir)
  const result = await runProcess(process.execPath, [...preload, '--input-type=module'], {
    cwd: root, env: { ...process.env, ...env, AMR_NEURAL_ARTIFACTS_DIR: dir, AMR_NEURAL_URL: '' },
    input: `
      import assert from 'node:assert/strict'
      import { LiveSessions } from './lib/mcp-live-session.mjs'
      const sessions = new LiveSessions()
      const options = { action: 'enable', confirmUserRequest: true, aaChannel: 'offline', neuralMode: 'local-onnx' }
      try {
        await sessions.call('live_recommender_session', options)
        const results = await Promise.all([
          sessions.call('live_recommender_session', { ...options, sessionId: 'a', warmupNeural: true }),
          sessions.call('live_recommender_session', { ...options, sessionId: 'b', warmupNeural: true }),
          sessions.call('recommend_models_live', { prompt: 'Review code' }),
        ])
        assert.ok(results.every(r => r.neuralStatus.active))
        const closing = sessions.close()
        const warming = sessions.call('live_recommender_session', { ...options, warmupNeural: true })
        const disabling = sessions.call('live_recommender_session', { action: 'disable' })
        await Promise.all([closing, warming, disabling])
        assert.equal(sessions.needsSidecar(), false)
        assert.equal((await sessions.call('live_recommender_session', {})).enabled, false)
      } finally {
        await sessions.close()
      }
    `,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout + result.stderr, '')
  assert.equal(pids().length, 1)
  assert.throws(() => process.kill(pids()[0], 0), { code: 'ESRCH' })
})

test('managed ONNX starts lazily, shares one child and reaps it on last disable and stdin EOF', async t => {
  const dir = temporary(t)
  const { pids, log, env, preload } = fakeSidecar(dir)
  const { tool, end } = mcp(t, dir, env, preload)
  const opts = { ...enable, aaChannel: 'offline' }
  denied(await tool(recommend, { prompt }))
  await tool(control, opts)
  await tool(control)
  await tool(sync)
  await tool(recommend, { prompt, useNeural: false })
  assert.ok(!existsSync(log))
  assert.equal((await tool(recommend, { prompt })).engine, 'hybrid-5dim-cross-attention')
  const [pid] = pids()
  assert.ok(process.kill(pid, 0))
  const b = { sessionId: 'b' }
  await tool(control, { ...opts, ...b, neuralMode: 'local-onnx' })
  await tool(control, { action: 'disable' })
  assert.equal((await tool(recommend, { ...b, prompt })).neuralStatus.active, true)
  assert.deepEqual(pids(), [pid])
  await tool(control, { ...b, action: 'disable' })
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.ok((await tool(control, { ...opts, warmupNeural: true })).neuralStatus.active)
  const [, second] = pids()
  assert.ok(process.kill(second, 0))
  await end()
  assert.throws(() => process.kill(second, 0), { code: 'ESRCH' })
})

test('managed ONNX exits before a mode change or last local disable returns, even with other sessions enabled', async t => {
  const dir = temporary(t)
  const { pids, env, preload } = fakeSidecar(dir)
  const { tool } = mcp(t, dir, env, preload)
  const local = { ...enable, aaChannel: 'offline', neuralMode: 'local-onnx', warmupNeural: true }
  const off = { ...enable, aaChannel: 'offline', neuralMode: 'off' }
  for (const change of [off, { ...off, neuralMode: 'external', neuralUrl: 'http://localhost:8789' }, { action: 'disable' }]) {
    assert.equal((await tool(control, local)).neuralStatus.active, true)
    const pid = pids().at(-1)
    await tool(control, { ...off, sessionId: 'other' })
    assert.ok(process.kill(pid, 0))
    await tool(control, change)
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    assert.equal((await tool(control, { sessionId: 'other' })).enabled, true)
  }
  assert.equal(pids().length, 3)
})
