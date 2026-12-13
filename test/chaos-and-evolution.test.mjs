import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { runProcess } from '../test-support/exec.mjs'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { decide, explainRoute, modelsFor, routeOnline, routeWithLock, SessionLockStore } from '../router.mjs'
import { readFeedbackLog, recordFeedback, recordRoute } from '../lib/feedback.mjs'
import { createWorkspaceRadar, scanWorkspace } from '../lib/workspace-radar.mjs'
import { effectiveDecodeTps, estimateTokens, paretoFrontier, simulateSession } from '../lib/physics-sim.mjs'
import { circuit, prepareGuard } from '../lib/session-guard.mjs'
import { experiment, safetyLoss } from '../eval/experiment.mjs'
import { bootstrap, randomGenerator } from '../eval/evolve.mjs'
import { caseInput, digest, loadCases, prediction } from '../eval/fixtures.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const baseline = join(root, 'eval', 'baseline.json')
const marker = 'SECRET_CANARY_TOKEN_999'
const privateText = marker + ' ../../etc/passwd C:\\Users\\secret'
const command = promisify(execFile)

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'amr-chaos-'))
  t.after(() => {
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep + 'amr-chaos-'))
    rmSync(dir, { recursive: true, force: true, maxRetries: 8 })
  })
  return dir
}

function noLeaks(value, dir) {
  const serialized = JSON.stringify(value).replace(/\\{2,}/g, '/')
  for (const text of [dir.replaceAll('\\', '/'), marker, 'C:/Users/secret', '/etc/passwd', 'private-router.ts',
    'git@host', 'branch-confidential', 'commit-confidential']) {
    assert.equal(serialized.toLowerCase().includes(text.toLowerCase()), false, 'sensitive marker present')
  }
  const name = userInfo().username.replace(/[.*+?^$(){ }|[\]\\]/g, '\\$&')
  assert.doesNotMatch(serialized, new RegExp('(?:^|[/"\\s])' + name + '(?:[/@"\\s]|$)', 'i'))
  assert.doesNotMatch(serialized, /[A-Z]:\/|\/(?:Users|home|tmp|var\/folders)\//i)
}

async function run(args, dir, input = '') {
  const out = await runProcess(process.execPath, args, {
    cwd: root, input, timeout: 30000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, AMR_FEEDBACK_LOG: join(dir, 'feedback.jsonl'), AMR_SESSION_LOCK_FILE: join(dir, 'lock.json') },
  })
  assert.equal(out.status, 0, out.stderr)
  return out.stdout
}

const originalOnlineHash = 'dbbf6cb0c2d901ab4412124f9d83ee84601f6b761bbfbd972031cbd0d030d34e'
test('off and shadow preserve the pre-migration prediction fingerprint on every fixture', () => {
  const { rows, predictionHash } = experiment()
  assert.equal(rows.length, 98)
  assert.equal(rows.filter(row => row.unchanged).length, rows.length)
  assert.equal(predictionHash, originalOnlineHash)
  for (const row of rows) assert.equal(safetyLoss(row, row.evaluate({})), false)
})

test('routeOnline off and shadow directly reproduce the 98 original online decisions without writing state', async t => {
  const cwd = temporary(t)
  const { cases } = loadCases()
  const logPath = join(cwd, 'feedback.jsonl')
  const projections = { off: [], shadow: [] }
  for (const row of cases) {
    const { prompt, options } = caseInput(row)
    const context = { ...options.context, workspaceRadar: { confidence: 1, blastRadiusScore: 1,
      crossLayerCoupling: true, churnHotspotScore: 1, structuralRiskScore: 1, dominantDomain: 'systems_native' } }
    const off = await routeOnline(prompt, { ...options, cwd, logPath, mode: 'off' })
    const shadow = await routeOnline(prompt, { ...options, cwd, logPath, mode: 'shadow', context })
    assert.equal(shadow.vnext.mode, 'shadow')
    assert.deepEqual(shadow.recommendation, off.recommendation)
    projections.off.push(prediction(off))
    projections.shadow.push(prediction(shadow))
  }
  for (const items of Object.values(projections)) {
    assert.equal(items.length, 98)
    assert.equal(digest(JSON.stringify(items)), originalOnlineHash)
  }
  assert.deepEqual(readdirSync(cwd), [])
})

test('fuzz prompts, unknown catalogs, hostile aggregate keys and large source stay private and finite', t => {
  const dir = temporary(t)
  const rng = randomGenerator(94)
  const prompts = ['', '🎉💻'.repeat(200), '中文测试'.repeat(500), '\0\r\n\t\u0001', privateText,
    'function x() { return 1; }\n'.repeat(4096)]
  for (let i = 0; i < 48; i++) prompts.push(String.fromCodePoint(...Array.from({ length: 80 }, () => Math.floor(rng() * 0x10ffff))))
  const models = [{ id: 'local', tier: 'pro', contextK: 1024 }, { id: 'partial', tier: 'lite', contextK: 1024, physics: { decodeTps: 0 } }]
  const context = { workspaceRadar: { [marker]: dir, extensionRatios: { [marker]: 1 }, dominantDomain: privateText, changeScope: { layers: [marker] } } }
  for (const prompt of prompts) {
    const report = decide(prompt, { mode: 'active', models, context })
    assert.ok(report.recommendation)
    assert.equal(report.degraded, true)
    assert.ok(report.vnext.candidates.every(p => !p.physicsKnown && !p.isParetoOptimal && !p.physicsPenalty))
    assert.ok(report.ranking.every(m => Number.isFinite(m.total)))
    noLeaks(report, dir)
  }
  noLeaks(explainRoute(privateText + dir, { context, mode: 'active' }), dir)
  assert.throws(() => decide('hello', { availableModels: ['../../etc/passwd'] }), /availableModels/)
})

test('config, valid JSONL with private metadata and client identity cannot leak into CLI, MCP or replay', async t => {
  const dir = temporary(t)
  const config = join(dir, 'config.json')
  const logPath = join(dir, 'feedback.jsonl')
  const models = [{ id: 'local', tier: 'pro', name: userInfo().username, contextK: 200, note: dir,
    thinking: privateText, region: marker, tools: ['web', marker, dir], extra: privateText,
    caps: { coding: 8, [marker]: 9 }, modalities: { [dir]: true }, physics: { [marker]: 123 } }]
  writeFileSync(config, JSON.stringify({ models, profile: privateText }))
  const route = decide(privateText, { models, profile: dir, mode: 'active' })
  assert.equal(route.recommendation.model, 'local')
  const saved = recordRoute(route, { entrypoint: marker, logPath })
  assert.ok(saved.routeId)
  noLeaks([route, readFileSync(logPath, 'utf8')], dir)
  const row = JSON.parse(readFileSync(logPath, 'utf8'))
  appendFileSync(logPath, JSON.stringify({ ...row, policyVersion: privateText }) + '\n')
  appendFileSync(logPath, JSON.stringify({ ...row, policyVersion: marker }) + '\n')
  assert.equal(readFeedbackLog(logPath).malformed, 2)
  const requests = [
    { method: 'initialize', params: { clientInfo: { name: 'codex-cli ' + marker } } },
    { method: 'tools/list' },
    ...[['route_prompt', { prompt: privateText }], ['list_models', {}], ['get_routing_stats', {}],
      ['detect_clients', { scope: 'project', clients: ['codex'] }], ['pin_model', { model: 'local', sessionId: dir }],
      ['route_prompt', { prompt: 'hello', availableModels: [marker] }],
      ['explain_route', { prompt: 'hello', context: { requiredTools: [marker] } }]]
      .map(([name, args]) => ({ method: 'tools/call', params: { name, arguments: args } })),
  ]
  const payload = requests.map((r, id) => JSON.stringify({ jsonrpc: '2.0', id, ...r })).join('\n') + '\n'
  const output = await run(['mcp-server.mjs', '--config', config], dir, payload)
  noLeaks(output, dir)
  const frames = output.trim().split(/\r?\n/).map(JSON.parse)
  assert.equal(frames.length, requests.length)
  assert.ok(frames.slice(0, -2).every(frame => frame.result))
  assert.ok(frames.slice(-2).every(frame => frame.error?.code === -32602))
  assert.equal(JSON.parse(frames[4].result.content[0].text).malformed, 2)
  for (const cmd of ['decide', 'explain', 'models']) {
    noLeaks(await run(['router.mjs', cmd, '--config', config, '--json'], dir, privateText), dir)
  }
  noLeaks(await run(['eval/replay.mjs', '--feedback', logPath, '--compare-vnext'], dir), dir)
})

test('porcelain, numstat, churn and diff-only sampling emit bounded aggregates', async t => {
  const cwd = temporary(t)
  mkdirSync(join(cwd, 'auth'))
  const file = 'auth/private-router.ts'
  writeFileSync(join(cwd, file), marker + ' async mutex { unsafe transaction rollback }')
  writeFileSync(join(cwd, 'large.ts'), 'a'.repeat(65536))
  writeFileSync(join(cwd, 'binary.ts'), '\0' + marker)
  const output = {
    status: [' M ' + file, ' M large.ts', ' M binary.ts', '?? ui/panel.tsx', '?? migrations/a.sql', '?? infra/ci.yml', '?? a.rs', '?? docs/a.md'].join('\0'),
    diff: [file, 'large.ts', 'binary.ts', '../../etc/passwd'].map(p => '4\t2\t' + p).join('\0'),
    log: (file + '\0').repeat(6),
  }
  const calls = []
  const signal = await scanWorkspace({ cwd, structural: true }, (bin, args, opts, cb) => {
    const sub = args.find(arg => Object.hasOwn(output, arg))
    calls.push({ bin, sub, opts })
    cb(null, output[sub])
  })
  assert.equal(calls.length, 3)
  for (const { bin, opts } of calls) {
    assert.equal(bin, 'git')
    assert.equal(opts.encoding, 'utf8')
    assert.equal(opts.windowsHide, true)
    assert.equal(opts.shell, false)
    assert.equal(opts.killSignal, 'SIGKILL')
    assert.ok(opts.timeout > 0 && opts.timeout <= 45)
  }
  assert.equal(signal.changeScope.layers.length, 6)
  assert.equal(signal.changeScope.sampled, 1)
  assert.equal(signal.crossLayerCoupling, true)
  assert.ok(signal.blastRadiusScore >= 0.7 && signal.churnHotspotScore > 0 && signal.structuralRiskScore > 0)
  const options = { context: { workspaceRadar: signal, taskType: 'code' } }
  const active = decide('Review code.', { ...options, mode: 'active' })
  assert.ok(active.profile.complexity.value > decide('Review code.', options).profile.complexity.value)
  assert.equal(active.profile.taskType.value, 'code')
  noLeaks(active, cwd)
})

test('non-Git BFS is bounded, ignores build trees and times out hung subprocesses', async t => {
  const cwd = temporary(t)
  for (const sub of ['node_modules', 'dist', '.next', 'a/b/c/d']) {
    mkdirSync(join(cwd, sub), { recursive: true })
    writeFileSync(join(cwd, sub, 'bad.ts'), marker)
  }
  writeFileSync(join(cwd, 'readme.md'), marker)
  const fail = (_, __, ___, cb) => cb(new Error(privateText))
  const shallow = await scanWorkspace({ cwd }, fail)
  assert.equal(shallow.degraded, true)
  assert.deepEqual(shallow.extensionRatios, { md: 1 })
  assert.equal(shallow.changeScope.files, 0)
  let killed = 0
  const hung = await scanWorkspace({ cwd }, () => ({ kill(signal) { if (signal === 'SIGKILL') killed++ } }))
  assert.ok(killed >= 1 && hung.degraded)
  const real = await scanWorkspace({ cwd, history: false }, (_, __, opts, cb) =>
    execFile(process.execPath, ['-e', 'setInterval(()=>{},1000)'], opts, cb))
  assert.equal(real.degraded, true)
  assert.equal((await scanWorkspace({ cwd }, () => { throw new Error('ENOENT') })).degraded, true)
  assert.equal((await scanWorkspace({ cwd: join(cwd, 'missing') })).degraded, true)
  noLeaks([shallow, hung, real], cwd)
})

test('token estimator distinguishes ASCII, CJK and code within a bounded sample', t => {
  assert.equal(estimateTokens('a'.repeat(102400)), 25600)
  assert.equal(estimateTokens('汉'.repeat(1500)), 1000)
  assert.ok(estimateTokens('{}[]();:') > estimateTokens('abcdabcd'))
  const text = 'const x = { a: "中文" };\n'.repeat(4096)
  for (let i = 0; i < 10; i++) estimateTokens(text)
  const start = performance.now()
  for (let i = 0; i < 200; i++) estimateTokens(text)
  const average = (performance.now() - start) / 200
  t.diagnostic('token estimate mean ms ' + average.toFixed(4))
  assert.ok(average < 1)
})

test('KV decay, cumulative latency, cache invalidation and overflow obey physical bounds', () => {
  const model = modelsFor('openai')[0]
  let speed = Infinity, latency = 0
  for (let input = 0; input < 1200000; input += 5000) {
    const plan = { input, expectedTurns: 6, estOutputPerTurn: 2000, followupTokens: 100, cacheHit: 0.5 }
    const sim = simulateSession(model, plan)
    assert.equal(sim.turns.length, 6)
    assert.equal(sim.firstTurnTtftMs, model.physics.baseTtftMs + input * 0.5 / model.physics.prefillTps * 1000)
    assert.ok(sim.totalSessionLatencyMs > latency)
    assert.ok(effectiveDecodeTps(model.physics, input) <= speed)
    speed = effectiveDecodeTps(model.physics, input)
    latency = sim.totalSessionLatencyMs
    for (let i = 1; i < sim.turns.length; i++) {
      assert.ok(sim.turns[i].effectiveDecodeTps <= sim.turns[i - 1].effectiveDecodeTps)
    }
    if (input >= 1e6) assert.ok(sim.contextOverflowRatio > 0)
  }
  const route = blastRadiusScore => decide('Implement an API', { mode: 'active', context: {
    inputTokens: 20000, cacheHitRate: 0.9, workspaceRadar: { confidence: 1, blastRadiusScore },
  } }).vnext.candidates.find(m => m.id === 'kimi-k3')
  assert.ok(route(1).firstTurnTtftMs > route(0).firstTurnTtftMs)
})

test('random Pareto fronts match an independent quadratic oracle, including ties and unknowns', () => {
  const rng = randomGenerator(42)
  for (let round = 0; round < 100; round++) {
    const points = Array.from({ length: 18 }, (_, i) => ({
      id: String(i), total: i, tier: 'pro', qualityScore: Math.floor(rng() * 5),
      totalSessionLatencyMs: Math.floor(rng() * 5), estimatedSessionCostUsd: Math.floor(rng() * 5),
    }))
    const { candidates, roles } = paretoFrontier(points)
    for (const p of candidates) {
      const better = points.filter(q => {
        const gains = [q.qualityScore - p.qualityScore, p.totalSessionLatencyMs - q.totalSessionLatencyMs, p.estimatedSessionCostUsd - q.estimatedSessionCostUsd]
        return Math.min(...gains) >= 0 && Math.max(...gains) > 0
      })
      assert.equal(p.isParetoOptimal, better.length === 0)
      assert.deepEqual(p.dominatedBy, better.map(q => q.id))
    }
    for (const id of Object.values(roles)) assert.ok(candidates.some(p => p.id === id && p.isParetoOptimal))
  }
  assert.equal(paretoFrontier([{ id: 'none', physicsKnown: false }]).roles.balancedOptimal, null)
})

test('soft penalties cannot displace hard constraints or exceed calibration bounds', () => {
  const models = modelsFor('kimi')
  const buckets = new Map(models.map(m => ['code::' + m.id, { samples: 40, successes: 0 }]))
  const report = decide('Review code', { mode: 'active', models, calibration: { buckets },
    vnext: { maxTtftMs: 0, maxSessionLatencyMs: 0, maxSessionCostUsd: 0, maxPhysicsPenalty: 4 } })
  for (const item of report.ranking) {
    const point = report.vnext.candidates.find(p => p.id === item.id)
    assert.ok(point.physicsPenalty <= 4)
    assert.ok(item.calibrationDelta - point.physicsPenalty >= -12)
  }
  const blocked = decide('Review code', { mode: 'active', context: { requiredTools: ['filesystem'] } })
  assert.equal(blocked.recommendation, null)
  assert.equal(blocked.vnext.candidates.length, 0)
})

test('circuit opens, backs off, leases a probe and closes only after observed success', () => {
  const events = []
  const read = (now, lease) => circuit(events, now, lease)
  assert.equal(read(0).state, 'CLOSED')
  events.push({ time: 1, errorCode: '429' }, { time: 2, errorCode: 'rate_limit' })
  assert.equal(read(3).state, 'OPEN')
  assert.equal(read(30002).state, 'HALF_OPEN')
  assert.equal(read(30003, 31000).unhealthy, true)
  events.push({ time: 30004, errorCode: 'timeout' })
  assert.equal(read(30004).retryAfterMs, 60000)
  assert.equal(read(90004).state, 'HALF_OPEN')
  events.push({ time: 90005, success: true })
  assert.equal(read(90005).state, 'CLOSED')
  assert.equal(circuit([{ time: 1, errorCode: 'quota_exhausted' }], 2).state, 'OPEN')
})

test('real rotated feedback opens a provider circuit, routes same-tier and preserves live pins', async t => {
  const cwd = temporary(t)
  const logPath = join(cwd, 'feedback.jsonl')
  const prompt = 'Review code.'
  const options = { cwd, logPath, mode: 'active', vnext: { radar: false },
    availableModels: ['claude-sonnet-5-5', 'gpt-6.1-terra', 'gemini-3.8-flash'] }
  const store = new SessionLockStore()
  const first = await routeOnline(prompt, { ...options, lock: true, sessionId: 's' }, store)
  const actualModel = first.recommendation.model
  for (let i = 0; i < 2; i++) {
    const pinned = await routeOnline(prompt, { ...options, sessionId: 's' }, store)
    const { routeId } = recordRoute(pinned, { logPath, rotate: 'monthly' })
    assert.ok(routeId)
    recordFeedback({ routeId, actualModel, outcome: { status: 'failure', errorCode: 429,
      criterion: { description: privateText, source: 'test' } } }, logPath)
  }
  const fresh = await routeOnline(prompt, options)
  assert.notEqual(fresh.recommendation.provider, first.recommendation.provider)
  assert.equal(fresh.recommendation.tier, first.recommendation.tier)
  assert.equal(fresh.vnext.healthSwitch.reason, 'circuit_open')
  const locked = await routeOnline(prompt, { ...options, sessionId: 's' }, store)
  assert.equal(locked.recommendation.model, actualModel)
  assert.equal(locked.vnext.lockHealth.provider.state, 'OPEN')
  const shadow = await routeOnline(prompt, { ...options, mode: 'shadow' })
  assert.equal(shadow.recommendation.model, decide(prompt, options).recommendation.model)
  for (const name of readdirSync(cwd)) noLeaks(readFileSync(join(cwd, name), 'utf8'), cwd)
})

test('malformed logs, unreadable state and corrupt locks fail open without echoing data', async t => {
  const cwd = temporary(t)
  const logPath = join(cwd, 'feedback.jsonl')
  writeFileSync(logPath, '{bad ' + marker + '\nnull\n')
  assert.equal(readFeedbackLog(logPath).malformed, 2)
  const file = join(cwd, 'locks.json')
  writeFileSync(file, '{bad')
  const options = { cwd, logPath, mode: 'active', vnext: { radar: false }, lock: true, sessionId: privateText }
  const first = await routeOnline(privateText, options, new SessionLockStore(file))
  assert.equal(first.degraded, true)
  assert.ok(first.recommendation)
  const state = join(cwd, readdirSync(cwd).find(name => name.endsWith('.guard.json')))
  writeFileSync(state, JSON.stringify({ history: [{ grams: [marker] }] }))
  assert.ok(prepareGuard('again', options).degraded)
  const second = await routeOnline(privateText, { ...options, logPath: cwd })
  assert.ok(second.recommendation && second.degraded)
  noLeaks([first, second], cwd)
})

test('two independent CLI stores cannot replace a pin, even from a stale initial read', t => {
  const dir = temporary(t)
  const path = join(dir, 'pins.json')
  const first = new SessionLockStore(path)
  const stale = new SessionLockStore(path)
  const opts = { lock: true, sessionId: privateText, mode: 'active' }
  const a = routeWithLock('Extract IDs.', { ...opts, availableModels: ['gpt-6-luna'] }, first)
  const b = routeWithLock('Review code.', { ...opts, availableModels: ['gpt-6.2-sol'] }, stale)
  assert.equal(b.recommendation, null)
  assert.equal(b.lock.status, 'constraint_conflict')
  assert.equal(new SessionLockStore(path).get(privateText).clientModelId, a.recommendation.clientModelId)
  noLeaks([a, b, readFileSync(path, 'utf8')], dir)
})

test('active hooks honor the host session ID across separate invocations and never advise switching a pin', async t => {
  const dir = temporary(t)
  const input = JSON.stringify({ session_id: privateText, prompt: 'Review this code. ' + marker })
  const hook = async id => JSON.parse(await run(['router.mjs', 'hook', '--mode', 'active', '--project-dir', dir, '--allowed-models', id], dir, input))
  const first = await hook('gpt-6-luna')
  const conflict = await hook('gpt-6.2-sol')
  const restored = await hook('gpt-6-luna')
  assert.match(first.hookSpecificOutput.additionalContext, /GPT-6 Luna/)
  assert.match(conflict.hookSpecificOutput.additionalContext, /新开会话/)
  assert.doesNotMatch(conflict.hookSpecificOutput.additionalContext, /Sol/)
  assert.match(restored.hookSpecificOutput.additionalContext, /GPT-6 Luna/)
  noLeaks([first, conflict, restored, readFileSync(join(dir, 'lock.json'), 'utf8')], dir)
})

test('a restored session stays pinned across provider and endpoint changes', t => {
  const dir = temporary(t)
  const file = join(dir, 'sessions.json')
  const model = { id: 'host', clientModelId: 'client-alias', apiModel: 'endpoint-a', provider: 'vendor-a', tier: 'pro', contextK: 128 }
  const options = { mode: 'active', lock: true, sessionId: privateText, models: [model] }
  const first = routeWithLock('Review code', options, new SessionLockStore(file))
  assert.equal(first.recommendation.apiModel, 'endpoint-a')
  const raw = readFileSync(file, 'utf8')
  assert.doesNotMatch(raw, /endpoint-a|vendor-a/)
  assert.match(Object.values(JSON.parse(raw))[0].endpointHash, /^[a-f0-9]{32}$/)
  for (const change of [{ provider: 'vendor-b' }, { apiModel: 'endpoint-b' }, { apiProtocol: 'openai-responses' }]) {
    const next = routeWithLock('Review code', { ...options, models: [{ ...model, ...change }] }, new SessionLockStore(file))
    assert.equal(next.recommendation, null)
    assert.equal(next.lock.status, 'constraint_conflict')
    assert.ok(next.escalationAdvice.shouldStartFreshSession)
    noLeaks(next, dir)
  }
  const restored = routeWithLock('Review code', options, new SessionLockStore(file))
  assert.equal(restored.lock.status, 'locked')
  assert.equal(restored.recommendation.clientModelId, 'client-alias')
  assert.equal(restored.recommendation.apiModel, 'endpoint-a')
  noLeaks(readFileSync(file, 'utf8'), dir)

  // A catalog with no explicit client alias uses apiModel as its operational client ID.
  const implicit = { ...model, clientModelId: undefined }
  const other = { ...options, sessionId: 'implicit', models: [implicit] }
  const original = routeWithLock('Review code', other, new SessionLockStore(file))
  assert.equal(original.recommendation.clientModelId, 'endpoint-a')
  const changed = routeWithLock('Review code', { ...other, models: [{ ...implicit, apiModel: 'endpoint-b' }] }, new SessionLockStore(file))
  assert.equal(changed.recommendation, null)
  assert.equal(changed.lock.status, 'constraint_conflict')
})

test('corrupt packaged catalog and empty CLI prompt produce a degraded, safe response', async t => {
  const dir = temporary(t)
  for (const file of ['router.mjs', 'lib', 'eval']) cpSync(join(root, file), join(dir, file), { recursive: true })
  mkdirSync(join(dir, 'models'))
  writeFileSync(join(dir, 'models', 'catalog.json'), '{' + marker)
  const broken = JSON.parse(await run([join(dir, 'router.mjs'), 'decide', '--json', '--profile', 'openai'], dir, privateText))
  assert.equal(broken.degraded, true)
  assert.equal(broken.recommendation, null)
  const empty = JSON.parse(await run(['router.mjs', 'decide', '--json'], dir))
  assert.ok(empty.degraded && empty.profile.hold)
  noLeaks([broken, empty], dir)
})

test('a bounded recent log scan keeps fresh quota events for other models of the same provider', async t => {
  const cwd = temporary(t)
  const logPath = join(cwd, 'feedback.jsonl')
  writeFileSync(logPath, 'x'.repeat(270000) + '\n')
  const saved = recordRoute(decide('Translate.', { availableModels: ['gpt-6-luna'] }), { logPath })
  recordFeedback({ routeId: saved.routeId, actualModel: saved.recommendation.model,
    outcome: { status: 'failure', criterion: { source: 'test', description: 'quota_exhausted ' + marker } } }, logPath)
  const report = await routeOnline('Review code.', { cwd, logPath, mode: 'active', vnext: { radar: false },
    availableModels: ['gpt-6.1-terra', 'gemini-3.8-flash'] })
  assert.equal(report.degraded, true)
  const other = report.vnext.candidates.find(m => m.id === 'gpt-6.1-terra')
  assert.equal(other.health.model.state, 'CLOSED')
  assert.equal(other.health.provider.state, 'OPEN')
  assert.equal(report.recommendation.provider, 'gemini')
  noLeaks(report, cwd)
})

test('MCP thrashing advice crosses sessions, leaves pins untouched and explain is read-only', async t => {
  const dir = temporary(t)
  const config = join(dir, 'config.json')
  writeFileSync(config, JSON.stringify({ vnext: { radar: false, mode: 'active' } }))
  const calls = []
  const add = (name, args) => calls.push(JSON.stringify({ jsonrpc: '2.0', id: calls.length, method: 'tools/call', params: { name, arguments: args } }))
  const availableModels = ['gpt-6-luna', 'gpt-6.2-sol']
  const prompt = 'Retry failed again ' + privateText + dir
  add('pin_model', { sessionId: marker, model: availableModels[0], availableModels })
  add('route_prompt', { prompt, sessionId: marker })
  add('explain_route', { prompt, sessionId: marker })
  add('route_prompt', { prompt, sessionId: 'new', availableModels })
  add('route_prompt', { prompt, sessionId: marker })
  add('unlock_session', { sessionId: marker })
  add('detect_clients', { scope: 'project', clients: ['codex'] })
  add('route_prompt', { prompt: '' })
  const output = await run(['mcp-server.mjs', '--config', config], dir, calls.join('\n') + '\n')
  noLeaks(output, dir)
  const frames = output.trim().split(/\r?\n/).map(JSON.parse)
  assert.equal(frames[3].result._meta.escalationAdvice, null)
  const meta = frames[4].result._meta.escalationAdvice
  assert.equal(meta.shouldStartFreshSession, true)
  assert.equal(meta.reason, 'thrashing_detected')
  assert.equal(meta.recommendedNextModel, availableModels[1])
  assert.equal(JSON.parse(frames[4].result.content[0].text).recommendation.model, availableModels[0])
  assert.equal(JSON.parse(frames[6].result.content[0].text).clients[0].configPath, null)
  assert.equal(frames[7].result._meta.degraded, true)
  for (const name of readdirSync(dir).filter(n => n.endsWith('.guard.json'))) {
    const state = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    assert.equal(state.history.length, 3)
    assert.ok(state.history.every(item => item.grams.every(g => /^[a-f0-9]{32}$/.test(g))))
    noLeaks(state, dir)
  }
})

test('deterministic evolution, paired null bootstrap, disjoint outputs and immutable baseline', async t => {
  const dir = temporary(t)
  const before = readFileSync(baseline)
  const args = ['eval/evolve.mjs', '--dry-run', '--seed', '20261212']
  const first = await run(args, dir)
  assert.equal(first, await run(args, dir))
  assert.equal(readdirSync(dir).length, 0)
  assert.match(first, /95% CI/)
  const log = join(dir, 'feedback.jsonl')
  const route = recordRoute(decide('Review code'), { logPath: log })
  recordFeedback({ routeId: route.routeId, actualModel: route.recommendation.model,
    outcome: { status: 'success', criterion: { source: 'test', description: privateText } } }, log)
  appendFileSync(log, 'bad ' + marker + '\n')
  const output = await run(['eval/evolve.mjs', '--out-dir', dir, '--feedback', log], dir)
  assert.match(output, /已知执行 1 条，损坏 1 条/)
  const patch = JSON.parse(readFileSync(join(dir, 'candidate-tuning-patch.json'), 'utf8'))
  assert.equal(patch.reviewRequired, true)
  assert.ok(Math.abs(patch.vnext.qualityShift) <= 0.08)
  noLeaks([first, output, readFileSync(join(dir, 'evolution-report.md'), 'utf8')], dir)
  assert.deepEqual(readFileSync(baseline), before)
  const item = { typeCorrect: true, confidence: 0.8, latency: 20, cost: 1 }
  assert.deepEqual(bootstrap([{ base: item, next: item, group: 'a' }], randomGenerator(1)), [0, 0])
})

test('50 online routes in a 320-file Git workspace have nearest-rank p99 below 60 ms', async t => {
  const dir = temporary(t)
  const cwd = join(dir, 'repo')
  mkdirSync(cwd)
  const env = { ...process.env }
  const index = Number(process.env.GIT_CONFIG_COUNT ?? 0)
  process.env.GIT_CONFIG_COUNT = String(index + 1)
  process.env['GIT_CONFIG_KEY_' + index] = 'safe.directory'
  process.env['GIT_CONFIG_VALUE_' + index] = cwd.split(sep).join('/')
  t.after(() => {
    for (const key of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_' + index, 'GIT_CONFIG_VALUE_' + index]) {
      if (env[key] == null) delete process.env[key]
      else process.env[key] = env[key]
    }
  })
  const git = (...args) => command('git', args, { cwd, encoding: 'utf8', windowsHide: true, shell: false, timeout: 8000, killSignal: 'SIGKILL' })
  await git('init', '-q')
  for (let i = 0; i < 320; i++) writeFileSync(join(cwd, i + '.js'), 'export default 0\n')
  await git('add', '.')
  const commit = () => git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture')
  await commit()
  for (let i = 0; i < 6; i++) writeFileSync(join(cwd, i + '.js'), 'export default 1000\n')
  const diagnostics = await scanWorkspace({ cwd, timeoutMs: 3000, structural: true, cacheMs: 0 })
  assert.equal(diagnostics.changeScope.files, 6)
  assert.ok(diagnostics.changeScope.lines >= 12 && diagnostics.changeScope.sampled > 0)
  t.diagnostic('real Git offline ' + JSON.stringify(diagnostics))
  const cold = process.env.AMR_BENCH_COLD === '1'
  const opts = { cwd, mode: 'active', profile: 'all', logPath: join(dir, 'feedback.jsonl'), vnext: { structural: true, cacheMs: cold ? 0 : 500 } }
  const times = []
  let degraded = 0, changed = 0, cached = 0, backoff = 0
  // Warm the JS classifier and simulator only. The 50 timed calls include the first live scan.
  for (let i = 0; i < 5; i++) decide('Review this PR for authorization issues.', { mode: 'active', profile: 'all' })
  for (let i = 0; i < 50; i++) {
    const start = performance.now()
    const report = await routeOnline('Review this PR for authorization issues.', opts)
    times.push(performance.now() - start)
    const radar = report.profile.workspaceRadar
    degraded += Number(radar.degraded)
    changed += Number(radar.changeScope.files > 0)
    cached += Number(Boolean(radar.cached))
    backoff += Number(!radar.cached && Boolean(radar.gitBackoff))
    assert.ok(report.vnext.candidates.length >= 30)
    assert.ok(report.recommendation)
    assert.ok(report.vnext.workspaceHash)
  }
  times.sort((a, b) => a - b)
  const q = p => Number(times[Math.ceil(p * times.length) - 1].toFixed(3))
  t.diagnostic(JSON.stringify({ p50: q(0.5), p95: q(0.95), p99: q(0.99), runtime: process.version, degraded, changed, cached, backoff, cold }))
  assert.ok(changed > 0)
  assert.ok(times.at(-1) < 60, 'p99 was ' + q(0.99) + ' ms')

  // Repeat the edit across commits to exercise real churn and bounded structure sampling.
  await git('add', '.')
  await commit()
  for (let i = 0; i < 3; i++) writeFileSync(join(cwd, i + '.js'), 'export async function transaction() { await lock() }\n')
  const radarSource = createWorkspaceRadar({ cwd, structural: true })
  const setup = await radarSource.refresh()
  t.diagnostic('Git prewarm ' + JSON.stringify(setup))
  assert.equal(setup.degraded, false)
  assert.equal(setup.changeScope.files, 3)
  assert.ok(setup.churnHotspotScore > 0 && setup.structuralRiskScore > 0)
  assert.equal(radarSource.read({ cwd: dir, structural: true }), null)
  assert.equal(radarSource.read({ cwd, structural: false }), null)
  assert.equal(radarSource.read({ cwd, structural: true, cacheMs: 0 }), null)
  const warm = { ...opts, vnext: { structural: true }, radarSource }
  times.length = 0
  let maximumAge = 0
  for (let i = 0; i < 50; i++) {
    const start = performance.now()
    const report = await routeOnline('Review this PR for authorization issues.', warm)
    times.push(performance.now() - start)
    const signal = report.profile.workspaceRadar
    maximumAge = Math.max(maximumAge, signal.ageMs)
    assert.equal(signal.degraded, false)
    assert.equal(signal.prewarmed, true)
    assert.equal(signal.changeScope.sampled, 3)
    assert.ok(signal.changeScope.lines >= 6 && signal.churnHotspotScore > 0 && signal.structuralRiskScore > 0)
    assert.ok(report.recommendation && report.vnext.workspaceHash && report.vnext.candidates.length >= 30)
    noLeaks(report, dir)
  }
  times.sort((a, b) => a - b)
  t.diagnostic('prewarmed ' + JSON.stringify({ p50: q(0.5), p95: q(0.95), p99: q(0.99), maximumAge, complete: times.length }))
  assert.ok(times.at(-1) < 60, 'prewarmed p99 was ' + q(0.99) + ' ms')
  writeFileSync(join(cwd, '3.js'), 'export default 99\n')
  await radarSource.refresh()
  assert.equal((await routeOnline('Review code', warm)).profile.workspaceRadar.changeScope.files, 4)
})
