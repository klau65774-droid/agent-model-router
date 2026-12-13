import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { runProcess } from '../test-support/exec.mjs'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { lockCodexConfig, unlockCodexConfig } from '../lib/clients.mjs'
import { createLockProxy, rewriteRequestBody } from '../lib/lock-proxy.mjs'

const REPO_DIR = fileURLToPath(new URL('../', import.meta.url))

async function withTempHome(fn) {
  const root = mkdtempSync(join(tmpdir(), 'amr-codex-lock-'))
  const home = join(root, 'home')
  const projectDir = join(root, 'project')
  mkdirSync(home, { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  const env = { HOME: home, USERPROFILE: home }
  try {
    return await fn({ root, home, projectDir, env })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('lockCodexConfig & unlockCodexConfig hard-lock model and effort without touching comments or tables', () => withTempHome(({ home, env }) => {
  mkdirSync(join(home, '.codex'), { recursive: true })
  const cfgPath = join(home, '.codex', 'config.toml')
  const original = [
    '# Keep my custom comments',
    'model = "gpt-5-mini"',
    '',
    '[mcp_servers.fs]',
    'command = "npx"',
    'args = ["-y", "mcp-fs"]',
    '',
  ].join('\n')
  writeFileSync(cfgPath, original)

  // dryRun writes nothing
  const dry = lockCodexConfig({ model: 'gpt-6.2-astra', effort: 'high', home, env, dryRun: true })
  assert.equal(dry.status, 'would_lock')
  assert.equal(readFileSync(cfgPath, 'utf8'), original)

  // Real lock writes top-level model + model_reasoning_effort and creates .bak
  const locked = lockCodexConfig({ model: 'gpt-6.2-astra', effort: 'high', home, env })
  assert.equal(locked.status, 'locked')
  assert.equal(locked.previousModel, 'gpt-5-mini')
  assert.ok(existsSync(`${cfgPath}.bak`))
  const updated = readFileSync(cfgPath, 'utf8')
  assert.match(updated, /# Keep my custom comments/)
  assert.match(updated, /model = "gpt-6\.2-astra"/)
  assert.match(updated, /model_reasoning_effort = "high"/)
  assert.match(updated, /\[mcp_servers\.fs\]/)

  // Restore backup brings back exact original file
  const restored = unlockCodexConfig({ restoreBackup: true, home, env })
  assert.equal(restored.status, 'restored')
  assert.equal(readFileSync(cfgPath, 'utf8'), original)
}))

test('CLI lock-client codex --dry-run works cleanly in project scope', () => withTempHome(async ({ projectDir }) => {
  const args = ['router.mjs', 'lock-client', 'codex', '--model', 'gpt-6.2-astra', '--effort', 'high', '--scope', 'project', '--project-dir', projectDir, '--dry-run']
  const options = { cwd: REPO_DIR }
  const res = await runProcess(process.execPath, [...args, '--json'], options)
  assert.equal(res.status, 0, res.stderr)
  const parsed = JSON.parse(res.stdout)
  assert.equal(parsed.status, 'would_lock')
  assert.equal(parsed.configPath, '[local]')
  assert.equal(parsed.model, 'gpt-6.2-astra')
  assert.equal(parsed.effort, 'high')
  const preview = await runProcess(process.execPath, args, options)
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stdout, /\[would_lock\].*未写入/)
  assert.match(preview.stdout, /model: 未设置 → gpt-6\.2-astra/)
  assert.equal(existsSync(join(projectDir, '.codex', 'config.toml')), false)
}))

test('rewriteRequestBody pins model and reasoning effort across OpenAI Responses, Chat and Anthropic with 0 context mutation', () => {
  const origInput = [{ role: 'user', content: 'keep exact prompt untouched' }]
  const r1 = rewriteRequestBody(
    { model: 'gpt-5-mini', reasoning: { effort: 'low', summary: 'auto' }, input: origInput },
    { model: 'gpt-6.2-astra', effort: 'high', pathname: '/v1/responses' },
  )
  assert.equal(r1.rewritten, true)
  assert.equal(r1.protocol, 'openai-responses')
  assert.equal(r1.body.model, 'gpt-6.2-astra')
  assert.equal(r1.body.reasoning.effort, 'high')
  assert.equal(r1.body.reasoning.summary, 'auto')
  assert.deepEqual(r1.body.input, origInput)

  const r2 = rewriteRequestBody(
    { model: 'claude-haiku-5-5', messages: origInput },
    { model: 'claude-opus-5-5', effort: 'max', pathname: '/v1/messages' },
  )
  assert.equal(r2.protocol, 'anthropic')
  assert.equal(r2.body.model, 'claude-opus-5-5')
  assert.equal(r2.body.output_config.effort, 'max')
  assert.deepEqual(r2.body.messages, origInput)

  const r3 = rewriteRequestBody(
    { model: 'deepseek-chat', messages: origInput },
    { model: 'gpt-6.2-astra', effort: 'high', pathname: '/v1/chat/completions' },
  )
  assert.equal(r3.protocol, 'openai-chat')
  assert.equal(r3.body.model, 'gpt-6.2-astra')
  assert.equal(r3.body.reasoning_effort, 'high')
  assert.deepEqual(r3.body.messages, origInput)
})

test('createLockProxy rewrites outbound model & streams SSE without leaking auth headers or mutating prompt', async () => {
  const received = []
  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
      received.push({ path: req.url, auth: req.headers.authorization, body })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"delta":"ok"}\n\n')
      res.end('data: [DONE]\n\n')
    })
  })

  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamAddr = upstream.address()
  const proxy = createLockProxy({
    upstream: `http://127.0.0.1:${upstreamAddr.port}`,
    model: 'gpt-6.2-astra',
    effort: 'high',
    protocol: 'openai-responses',
    host: '127.0.0.1',
    port: 0,
  })
  const info = await proxy.listen()

  try {
    const secret = randomUUID()
    const secretHeader = `Bearer ${secret}`
    const resp = await fetch(`${info.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: secretHeader },
      body: JSON.stringify({
        model: 'gpt-5-mini',
        reasoning: { effort: 'low' },
        input: 'Refactor this concurrent queue.',
      }),
    })
    assert.equal(resp.status, 200)
    assert.equal(resp.headers.get('x-amr-locked-model'), 'gpt-6.2-astra')
    const sseText = await resp.text()
    assert.match(sseText, /"delta":"ok"/)

    assert.equal(received.length, 1)
    assert.equal(received[0].auth, secretHeader)
    assert.equal(received[0].body.model, 'gpt-6.2-astra')
    assert.equal(received[0].body.reasoning.effort, 'high')
    assert.equal(received[0].body.input, 'Refactor this concurrent queue.')

    const statusResp = await fetch(`${info.url}/__amr/status`)
    const statusJson = await statusResp.json()
    assert.equal(statusJson.locked, true)
    assert.equal(statusJson.model, 'gpt-6.2-astra')
    assert.equal(statusJson.rewrittenRequests, 1)
    assert.equal(JSON.stringify(statusJson).includes(secret), false)
    assert.equal(statusJson.upstreamHost, null)
  } finally {
    await proxy.close()
    await new Promise(resolve => upstream.close(resolve))
  }
})

test('createLockProxy rejects non-loopback bind addresses', () => {
  assert.throws(() => createLockProxy({
    upstream: 'https://api.openai.com',
    model: 'gpt-6.2-astra',
    host: '0.0.0.0',
  }), /loopback/)
})
