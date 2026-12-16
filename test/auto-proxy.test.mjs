import assert from 'node:assert/strict'
import http from 'node:http'
import { describe, it } from 'node:test'
import { mergeLiveAndLocalCatalog } from '../lib/aa-merger.mjs'
import { createAutoProxy, extractProxyPrompt } from '../lib/auto-proxy.mjs'
import { LiveSessions } from '../lib/mcp-live-session.mjs'
import {
  buildPlatformDispatch,
  expandEffortVariantsForLockedModel,
  filterChatModelIds,
  scopeCandidatesToPlatform,
} from '../lib/platform-pool.mjs'

function startMockUpstream(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise(r => server.close(() => r())),
      })
    })
  })
}

describe('platform-pool scoping and single-model effort expansion', () => {
  it('scopes codex client strictly to openai models and synthesizes newer wire models like gpt-6.3-astra', () => {
    const merged = mergeLiveAndLocalCatalog({ aaModels: [], expandLocalEfforts: true })

    const codexScoped = scopeCandidatesToPlatform({
      candidates: merged.candidates,
      client: 'OpenAI Codex',
    })
    assert.equal(codexScoped.poolInfo.scopeMode, 'platform-profile')
    assert.equal(codexScoped.poolInfo.clientId, 'codex')
    assert.equal(codexScoped.poolInfo.profile, 'openai')
    assert.ok(codexScoped.candidates.length > 0)
    assert.ok(codexScoped.candidates.every(c => c.provider === 'openai'))

    const whitelistScoped = scopeCandidatesToPlatform({
      candidates: merged.candidates,
      client: 'codex',
      availableModels: ['gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.3-astra'],
    })
    assert.equal(whitelistScoped.poolInfo.scopeMode, 'whitelist')
    assert.deepEqual(whitelistScoped.poolInfo.models.sort(), ['gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.3-astra'])
    const astraVariants = whitelistScoped.candidates.filter(c => c.clientModelId === 'gpt-6.3-astra')
    assert.ok(astraVariants.length >= 1)
    assert.equal(astraVariants[0].tier, 'flagship')
    assert.equal(astraVariants[0].catalogMatch, 'fallback')
  })

  it('recognizes Antigravity model families and builds platformDispatch', () => {
    const merged = mergeLiveAndLocalCatalog({ aaModels: [], expandLocalEfforts: true })
    const agy = scopeCandidatesToPlatform({
      candidates: merged.candidates,
      client: 'Google Antigravity',
      availableModels: ['gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-neon'],
    })
    assert.deepEqual(agy.poolInfo.models.sort(), ['gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon'])
    const byModel = new Map(agy.candidates.map(c => [c.clientModelId, c]))
    assert.equal(byModel.get('gemini-4-hydrogen').tier, 'lite')
    assert.equal(byModel.get('gemini-4-carbon').tier, 'pro')
    assert.equal(byModel.get('gemini-4-neon').tier, 'flagship')

    const heavyDispatch = buildPlatformDispatch(
      { clientModelId: 'gemini-4-neon', tier: 'flagship', effort: 'high' },
      { client: 'antigravity', safetyCritical: true },
    )
    assert.equal(heavyDispatch.platform, 'antigravity')
    assert.equal(heavyDispatch.subagentModel, 'pro')
    assert.equal(heavyDispatch.proxyCompatible, false)

    const lightDispatch = buildPlatformDispatch(
      { clientModelId: 'gemini-4-hydrogen', tier: 'lite', effort: 'low' },
      { client: 'antigravity', safetyCritical: false },
    )
    assert.equal(lightDispatch.subagentModel, 'flash_lite')
  })

  it('expands a locked flagship model into all 4 effort levels with valid 26-d features', () => {
    const merged = mergeLiveAndLocalCatalog({ aaModels: [], expandLocalEfforts: true })
    const variants = expandEffortVariantsForLockedModel(merged.candidates, 'gpt-6.3-astra')
    const efforts = variants.map(v => v.effort)
    assert.deepEqual(efforts, ['low', 'medium', 'high', 'max'])
    for (const v of variants) {
      assert.equal(v.clientModelId, 'gpt-6.3-astra')
      assert.equal(v.features.length, 26)
      assert.ok(v.features.every(Number.isFinite))
    }
  })

  it('filters out non-chat models from /v1/models responses', () => {
    const kept = filterChatModelIds([
      { id: 'gpt-6-luna' },
      { id: 'gpt-6.3-astra' },
      { id: 'text-embedding-3-large' },
      { id: 'whisper-1' },
      { id: 'tts-1-hd' },
      { id: 'omni-moderation-latest' },
      { id: 'dall-e-3' },
    ])
    assert.deepEqual(kept, ['gpt-6-luna', 'gpt-6.3-astra'])
  })
})

describe('extractProxyPrompt', () => {
  it('strips Codex harness XML wrappers and AGENTS.md prelude to isolate real user prompts', () => {
    const extracted = extractProxyPrompt({
      model: 'auto',
      instructions: 'You are Codex.',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for repo\nFollow rules.' }] },
        { role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<cwd>C:/repo</cwd>\n</environment_context>' }] },
        { role: 'user', content: [{ type: 'input_text', text: '设计一个生产环境分布式锁状态机，绝不能出错' }] },
        { role: 'assistant', content: [{ type: 'output_text', text: '好的，方案如下...' }] },
        { role: 'user', content: [{ type: 'input_text', text: '把变量名 foo 改成 bar' }, { type: 'input_image', image_url: 'data:image/png;base64,AA==' }] },
      ],
    }, 'auto', '/v1/responses')

    assert.equal(extracted.routable, true)
    assert.equal(extracted.protocol, 'openai-responses')
    assert.equal(extracted.firstPrompt, '设计一个生产环境分布式锁状态机，绝不能出错')
    assert.equal(extracted.latestPrompt, '把变量名 foo 改成 bar')
    assert.equal(extracted.userTurnCount, 2)
    assert.equal(extracted.hasImage, true)
  })
})

describe('createAutoProxy (Grok-Auto one-model-per-session + follow-up effort adaptation)', () => {
  it('pins model on Turn 1, holds on tool loops, adapts ONLY effort on Turn 2/3, and chains previous_response_id', async () => {
    const received = []
    const upstream = await startMockUpstream((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
        received.push({ path: req.url, body })
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { object: 'response', id: 'resp_sessionA_turn1' } })}\n\n`)
        res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_sessionA_turn1', status: 'completed' } })}\n\n`)
        res.end()
      })
    })

    const proxy = createAutoProxy({
      upstream: `${upstream.url}/v1`,
      client: 'codex',
      availableModels: ['gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.3-astra'],
      aaChannel: 'offline',
      neuralMode: 'off',
    })
    const info = await proxy.listen()

    try {
      const secretToken = 'Bearer dummy-test-token-do-not-leak-9999'
      const turn1Prompt = '请为生产环境支付系统设计分布式一致性架构并做死锁安全审计，绝不能出错'

      // Turn 1: hard safety-critical prompt -> pins flagship model at high/xhigh
      const r1 = await fetch(`${info.url}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: secretToken },
        body: JSON.stringify({
          model: 'auto',
          prompt_cache_key: 'thread-alpha-01',
          input: [{ role: 'user', content: [{ type: 'input_text', text: turn1Prompt }] }],
        }),
      })
      assert.equal(r1.status, 200)
      await r1.text()
      assert.equal(r1.headers.get('x-amr-session-lock'), 'pinned')
      const lockedModel = r1.headers.get('x-amr-routed-model')
      const turn1Effort = r1.headers.get('x-amr-routed-effort')
      assert.ok(['gpt-6.3-astra', 'gpt-6.2-sol'].includes(lockedModel), `expected flagship, got ${lockedModel}`)
      assert.ok(['high', 'xhigh'].includes(turn1Effort), `expected high/xhigh on Turn 1, got ${turn1Effort}`)
      // Verify no /v1/v1 double prefixing
      assert.equal(received[0].path, '/v1/responses')
      assert.equal(received[0].body.model, lockedModel)
      assert.equal(received[0].body.reasoning.effort, turn1Effort)

      // Tool-call continuation (same user prompt, tool output appended) -> O(1) held
      const rTool = await fetch(`${info.url}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: secretToken },
        body: JSON.stringify({
          model: 'auto',
          prompt_cache_key: 'thread-alpha-01',
          input: [
            { role: 'user', content: [{ type: 'input_text', text: turn1Prompt }] },
            { type: 'function_call_output', call_id: 'call_1', output: 'tests passed' },
          ],
        }),
      })
      await rTool.text()
      assert.equal(rTool.headers.get('x-amr-session-lock'), 'held')
      assert.equal(rTool.headers.get('x-amr-routed-model'), lockedModel)
      assert.equal(rTool.headers.get('x-amr-routed-effort'), turn1Effort)

      // Turn 2: trivial supplementary follow-up -> SAME lockedModel, effort drops to low!
      const r2 = await fetch(`${info.url}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: secretToken },
        body: JSON.stringify({
          model: 'auto',
          prompt_cache_key: 'thread-alpha-01',
          input: [
            { role: 'user', content: [{ type: 'input_text', text: turn1Prompt }] },
            { role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] },
            { role: 'user', content: [{ type: 'input_text', text: '把上面的标题翻译成英文并提取 CSV 两列字段' }] },
          ],
        }),
      })
      await r2.text()
      assert.equal(r2.headers.get('x-amr-routed-model'), lockedModel, 'MUST NOT change model mid-session')
      assert.equal(r2.headers.get('x-amr-routed-effort'), 'low')
      assert.equal(r2.headers.get('x-amr-session-lock'), 'effort-adapted')
      assert.equal(received[2].body.model, lockedModel)
      assert.equal(received[2].body.reasoning.effort, 'low')

      // Turn 3 via previous_response_id WITHOUT prompt_cache_key or Turn 1 text -> STILL keeps lockedModel and elevates effort!
      const r3 = await fetch(`${info.url}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: secretToken },
        body: JSON.stringify({
          model: 'auto',
          previous_response_id: 'resp_sessionA_turn1',
          input: '现在对核心状态机做生产环境零停机迁移和并发竞态严格形式化证明，不能出错',
        }),
      })
      await r3.text()
      assert.equal(r3.headers.get('x-amr-routed-model'), lockedModel, 'previous_response_id chain MUST preserve Turn-1 model')
      assert.ok(['high', 'xhigh'].includes(r3.headers.get('x-amr-routed-effort')))
      assert.equal(r3.headers.get('x-amr-session-lock'), 'effort-adapted')

      // Independent Session B: trivial Turn 1 -> routes freshly to lite model gpt-6-luna @ low
      const rB = await fetch(`${info.url}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: secretToken },
        body: JSON.stringify({
          model: 'auto',
          prompt_cache_key: 'thread-beta-02',
          input: 'Extract the asset ID and quantity columns into CSV, keep it cheap and fast',
        }),
      })
      await rB.text()
      assert.equal(rB.headers.get('x-amr-session-lock'), 'pinned')
      assert.equal(rB.headers.get('x-amr-routed-model'), 'gpt-6-luna')
      assert.equal(rB.headers.get('x-amr-routed-effort'), 'low')

      // Status endpoint MUST NOT leak secrets or prompts
      const statusText = await (await fetch(`${info.url}/__amr/status`)).text()
      assert.ok(!statusText.includes('dummy-test-token'))
      assert.ok(!statusText.includes('分布式一致性'))
      const status = JSON.parse(statusText)
      assert.equal(status.oneModelPerSession, true)
      assert.equal(status.activeSessions, 2)
      assert.equal(status.stats.pinnedSessions, 2)
      assert.ok(status.stats.effortAdaptedRequests >= 2)
    } finally {
      await proxy.close()
      await upstream.close()
    }
  })

  it('supports routeWhen=auto-alias, Anthropic protocol, and upstream /v1/models discovery', async () => {
    const received = []
    const upstream = await startMockUpstream((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          data: [
            { id: 'claude-haiku-5-5' },
            { id: 'claude-opus-5-5' },
            { id: 'text-embedding-3-small' },
          ],
        }))
        return
      }
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        received.push(body)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'msg_1', type: 'message', content: [{ type: 'text', text: 'ok' }] }))
      })
    })

    const proxy = createAutoProxy({
      upstream: upstream.url,
      protocol: 'anthropic',
      routeWhen: 'auto-alias',
      discoverModels: true,
      aaChannel: 'offline',
      neuralMode: 'off',
    })
    const info = await proxy.listen()

    try {
      // Explicit model passes through untouched when routeWhen=auto-alias
      const rPass = await fetch(`${info.url}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'test-api-key-placeholder' },
        body: JSON.stringify({
          model: 'claude-sonnet-5-5',
          messages: [{ role: 'user', content: 'Hello' }],
        }),
      })
      assert.equal(rPass.status, 200)
      assert.equal(rPass.headers.get('x-amr-routed-model'), null)
      assert.equal(received[0].model, 'claude-sonnet-5-5')

      // model="auto" triggers /v1/models discovery + Anthropic effort rewrite
      const rAuto = await fetch(`${info.url}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'test-api-key-placeholder' },
        body: JSON.stringify({
          model: 'auto',
          messages: [{ role: 'user', content: 'Audit this production authentication middleware for security vulnerabilities, zero bugs allowed' }],
        }),
      })
      assert.equal(rAuto.status, 200)
      assert.equal(rAuto.headers.get('x-amr-routed-model'), 'claude-opus-5-5')
      assert.equal(received[1].model, 'claude-opus-5-5')
      assert.deepEqual(received[1].thinking, { type: 'adaptive' })
      assert.ok(['high', 'max'].includes(received[1].output_config.effort))
    } finally {
      await proxy.close()
      await upstream.close()
    }
  })

  it('rejects non-loopback hosts and invalid configuration', () => {
    assert.throws(() => createAutoProxy({ upstream: 'https://api.openai.com/v1', host: '0.0.0.0' }), TypeError)
    assert.throws(() => createAutoProxy({ upstream: 'ftp://example.com' }), TypeError)
    assert.throws(() => createAutoProxy({ upstream: 'https://api.openai.com/v1', routingMode: 'invalid' }), TypeError)
  })
})

describe('MCP LiveSessions platform auto-scoping and one-model-per-session lock', () => {
  it('scopes Codex session strictly to OpenAI models and adapts only effort on Turn 2 when lockModelPerSession=true', async () => {
    const sessions = new LiveSessions({
      getHostContext: () => ({ client: 'OpenAI Codex', profile: 'openai' }),
    })
    try {
      const enabled = await sessions.call('live_recommender_session', {
        action: 'enable',
        sessionId: 'codex-auto-1',
        confirmUserRequest: true,
        aaChannel: 'offline',
        neuralMode: 'off',
        lockModelPerSession: true,
      })
      assert.equal(enabled.ok, true)
      assert.equal(enabled.lockModelPerSession, true)

      const turn1 = await sessions.call('recommend_models_live', {
        sessionId: 'codex-auto-1',
        prompt: '请为生产环境高并发 Rust 服务做架构设计与安全审计，不能出错',
      })
      assert.equal(turn1.ok, true)
      assert.equal(turn1.platformPool.scopeMode, 'platform-profile')
      assert.equal(turn1.platformPool.profile, 'openai')
      assert.ok(turn1.recommendations.every(r => r.provider === 'openai'))
      assert.equal(turn1.platformDispatch.platform, 'codex')
      assert.equal(turn1.sessionLock.status, 'pinned')
      const lockedModel = turn1.sessionLock.lockedModel

      const turn2 = await sessions.call('recommend_models_live', {
        sessionId: 'codex-auto-1',
        prompt: '把刚才的标题翻译成英文并提取成两列 CSV',
      })
      assert.equal(turn2.ok, true)
      assert.equal(turn2.sessionLock.lockedModel, lockedModel)
      assert.equal(turn2.recommendations[0].clientModelId, lockedModel)
      assert.equal(turn2.sessionLock.effort, 'low')
      assert.equal(turn2.sessionLock.effortChanged, true)
      assert.equal(turn2.sessionLock.status, 'effort_adapted')
    } finally {
      await sessions.close()
    }
  })
})
