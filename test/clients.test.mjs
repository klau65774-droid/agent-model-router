import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { runProcess } from '../test-support/exec.mjs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  CLIENT_SPECS,
  connectClient,
  disconnectClient,
  inferProfileFromClientInfo,
  inspectClients,
  parseJsonc,
  SERVER_NAME,
  SUPPORTED_CLIENT_IDS,
  syncClients,
} from '../lib/clients.mjs'

const REPO_DIR = fileURLToPath(new URL('../', import.meta.url))

async function withTempEnv(fn) {
  const root = mkdtempSync(join(tmpdir(), 'amr-clients-test-'))
  const home = join(root, 'home')
  const projectDir = join(root, 'project')
  mkdirSync(home, { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  const env = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), APPDATA: join(home, 'AppData', 'Roaming') }
  try {
    return await fn({ root, home, projectDir, env })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('supports 15 distinct AI clients (including Codex & Google Antigravity) and infers profiles from MCP clientInfo', () => {
  assert.equal(CLIENT_SPECS.length, 15)
  assert.equal(new Set(SUPPORTED_CLIENT_IDS).size, 15)
  assert.ok(SUPPORTED_CLIENT_IDS.includes('antigravity'))
  assert.ok(SUPPORTED_CLIENT_IDS.includes('codex'))
  assert.equal(inferProfileFromClientInfo('claude-code'), 'claude')
  assert.equal(inferProfileFromClientInfo('Claude Desktop'), 'claude')
  assert.equal(inferProfileFromClientInfo('openai-codex-cli'), 'openai')
  assert.equal(inferProfileFromClientInfo('Google Antigravity'), 'all')
  assert.equal(inferProfileFromClientInfo('kimi-code'), 'kimi')
  assert.equal(inferProfileFromClientInfo('gemini-cli'), 'gemini')
  assert.equal(inferProfileFromClientInfo('qwen-code'), 'qwen')
  assert.equal(inferProfileFromClientInfo('Cursor'), 'all')
  assert.equal(inferProfileFromClientInfo('Visual Studio Code'), 'all')
  assert.equal(inferProfileFromClientInfo('Zed'), 'all')
  assert.equal(inferProfileFromClientInfo('unknown-host'), null)
})

test('parseJsonc strips comments and trailing commas while preserving URLs inside strings', () => {
  const raw = `{
    // line comment
    "servers": {
      /* block comment */
      "docs": { "url": "https://example.com/a//b", },
    },
  }`
  const parsed = parseJsonc(raw)
  assert.equal(parsed.servers.docs.url, 'https://example.com/a//b')
})

test('inspectClients extracts non-secret declaredModels (including Codex profile overlays) and never leaks secrets', () => withTempEnv(({ home, env }) => {
  const secretToken = randomUUID()
  const claudeCfg = join(home, '.claude.json')
  writeFileSync(claudeCfg, JSON.stringify({
    model: 'claude-sonnet-4-6',
    apiKey: secretToken,
    mcpServers: {
      github: { command: 'npx', args: ['-y', 'mcp-github'], env: { GITHUB_TOKEN: secretToken } },
    },
  }, null, 2))

  mkdirSync(join(home, '.codex'), { recursive: true })
  writeFileSync(join(home, '.codex', 'config.toml'), [
    'model = "gpt-5.3-codex"',
    `api_key = "${secretToken}"`,
    '[profiles.fast]',
    'model = "gpt-5.4-mini"',
    '[mcp_servers.fs]',
    'command = "npx"',
    'args = ["-y", "mcp-fs"]',
  ].join('\n') + '\n')
  writeFileSync(join(home, '.codex', 'deep.config.toml'), 'model = "gpt-5.4"\n')

  mkdirSync(join(home, '.gemini', 'config'), { recursive: true })
  writeFileSync(join(home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
    availableModels: ['gemini-3.1-pro', 'claude-sonnet-4-6'],
    mcpServers: {
      remote: { serverUrl: 'https://example.com/mcp', headers: { Authorization: `Bearer ${secretToken}` } },
    },
  }, null, 2))

  const rows = inspectClients({ home, env, platform: 'linux', scope: 'global' })
  const serialized = JSON.stringify(rows)
  assert.equal(serialized.includes(secretToken), false)
  assert.equal(serialized.includes('GITHUB_TOKEN'), false)

  const claude = rows.find(r => r.id === 'claude-code')
  assert.equal(claude.installed, true)
  assert.equal(claude.registered, false)
  assert.equal(claude.existingServersCount, 1)
  assert.equal(claude.inferredProfile, 'claude')
  assert.deepEqual(claude.declaredModels, ['claude-sonnet-4-6'])

  const codex = rows.find(r => r.id === 'codex')
  assert.equal(codex.installed, true)
  assert.equal(codex.registered, false)
  assert.equal(codex.existingServersCount, 1)
  assert.equal(codex.inferredProfile, 'openai')
  assert.deepEqual(codex.declaredModels, ['gpt-5.3-codex', 'gpt-5.4-mini', 'gpt-5.4'])

  const ag = rows.find(r => r.id === 'antigravity')
  assert.equal(ag.installed, true)
  assert.equal(ag.registered, false)
  assert.equal(ag.existingServersCount, 1)
  assert.deepEqual(ag.declaredModels, ['gemini-3.1-pro', 'claude-sonnet-4-6'])
}))

test('connectClient & disconnectClient preserve existing config across Antigravity, Codex TOML, JSON and JSONC schemas', () => withTempEnv(({ home, projectDir, env }) => {
  const secret = randomUUID()

  // 1. Google Antigravity (global ~/.gemini/config/mcp_config.json & project .agents/mcp_config.json)
  const agDir = join(home, '.gemini', 'config')
  mkdirSync(agDir, { recursive: true })
  const agPath = join(agDir, 'mcp_config.json')
  writeFileSync(agPath, JSON.stringify({
    mcpServers: { existing: { serverUrl: 'https://example.com/mcp', headers: { Authorization: secret } } },
  }, null, 2))
  const agRes = connectClient('antigravity', REPO_DIR, { home, env, platform: 'linux' })
  assert.equal(agRes.status, 'installed')
  assert.equal(agRes.configPath, agPath)
  const agCfg = JSON.parse(readFileSync(agPath, 'utf8'))
  assert.equal(agCfg.mcpServers.existing.headers.Authorization, secret)
  assert.equal(agCfg.mcpServers[SERVER_NAME].command, 'node')
  assert.ok(agCfg.mcpServers[SERVER_NAME].args.includes('antigravity'))

  const agProj = connectClient('antigravity', REPO_DIR, { home, env, platform: 'linux', scope: 'project', projectDir })
  assert.equal(agProj.status, 'installed')
  assert.equal(agProj.configPath, join(projectDir, '.agents', 'mcp_config.json'))

  // 2. Kimi Code (JSON with transport: stdio)
  mkdirSync(join(home, '.kimi-code'), { recursive: true })
  const kimiPath = join(home, '.kimi-code', 'mcp.json')
  writeFileSync(kimiPath, JSON.stringify({ mcpServers: { other: { command: 'echo', env: { KEY: secret } } } }, null, 2))
  const kimiRes = connectClient('kimi-code', REPO_DIR, { home, env, platform: 'linux' })
  assert.equal(kimiRes.status, 'installed')
  assert.ok(existsSync(`${kimiPath}.bak`))
  const kimiCfg = JSON.parse(readFileSync(kimiPath, 'utf8'))
  assert.equal(kimiCfg.mcpServers.other.env.KEY, secret)
  assert.equal(kimiCfg.mcpServers[SERVER_NAME].transport, 'stdio')

  // 3. Codex CLI (TOML non-destructive upsert & removal preserving comments)
  mkdirSync(join(home, '.codex'), { recursive: true })
  const codexPath = join(home, '.codex', 'config.toml')
  writeFileSync(codexPath, [
    '# User custom codex config',
    'model = "gpt-5.4"',
    '',
    '[mcp_servers.existing]',
    'command = "uvx"',
    'args = ["mcp-git"]',
    '',
  ].join('\n'))
  const codexRes = connectClient('codex', REPO_DIR, { home, env, platform: 'linux' })
  assert.equal(codexRes.status, 'installed')
  const codexRaw = readFileSync(codexPath, 'utf8')
  assert.match(codexRaw, /# User custom codex config/)
  assert.match(codexRaw, /\[mcp_servers\.existing\]/)
  assert.match(codexRaw, /\[mcp_servers\.agent-model-router\]/)
  assert.match(codexRaw, /"--profile", "openai"/)

  const codexUpd = connectClient('codex', REPO_DIR, { home, env, platform: 'linux', profile: 'us' })
  assert.equal(codexUpd.status, 'updated')
  const codexRaw2 = readFileSync(codexPath, 'utf8')
  assert.equal((codexRaw2.match(/\[mcp_servers\.agent-model-router\]/g) ?? []).length, 1)
  assert.match(codexRaw2, /"--profile", "us"/)

  const codexDel = disconnectClient('codex', { home, env, platform: 'linux' })
  assert.equal(codexDel.status, 'removed')
  const codexAfter = readFileSync(codexPath, 'utf8')
  assert.match(codexAfter, /\[mcp_servers\.existing\]/)
  assert.doesNotMatch(codexAfter, /agent-model-router/)

  // 4. VS Code (JSONC with rootKey = servers, type = stdio)
  const vscodeDir = join(home, '.config', 'Code', 'User')
  mkdirSync(vscodeDir, { recursive: true })
  const vscodePath = join(vscodeDir, 'mcp.json')
  writeFileSync(vscodePath, '{\n  // comment\n  "servers": { "demo": { "type": "stdio", "command": "node" }, }\n}\n')
  const vsRes = connectClient('vscode', REPO_DIR, { home, env, platform: 'linux' })
  assert.equal(vsRes.status, 'installed')
  const vsCfg = JSON.parse(readFileSync(vscodePath, 'utf8'))
  assert.equal(vsCfg.servers[SERVER_NAME].type, 'stdio')
  assert.ok(vsCfg.servers.demo)

  // 5. OpenCode (JSONC with rootKey = mcp, type = local) & Zed (context_servers)
  const ocRes = connectClient('opencode', REPO_DIR, { home, env, platform: 'linux' })
  assert.equal(ocRes.status, 'installed')
  const ocCfg = JSON.parse(readFileSync(ocRes.configPath, 'utf8'))
  assert.equal(ocCfg.mcp[SERVER_NAME].type, 'local')
  assert.equal(ocCfg.mcp[SERVER_NAME].enabled, true)

  const zedRes = connectClient('zed', REPO_DIR, { home, env, platform: 'linux' })
  assert.equal(zedRes.status, 'installed')
  const zedCfg = JSON.parse(readFileSync(zedRes.configPath, 'utf8'))
  assert.equal(zedCfg.context_servers[SERVER_NAME].command.path, 'node')
}))

test('protects corrupt JSON files with .corrupt.bak and dryRun writes nothing', () => withTempEnv(({ home, env }) => {
  const claudePath = join(home, '.claude.json')
  writeFileSync(claudePath, '{ invalid json !!!')

  const dry = connectClient('claude-code', REPO_DIR, { home, env, platform: 'linux', dryRun: true })
  assert.equal(dry.status, 'error')
  assert.equal(existsSync(`${claudePath}.corrupt.bak`), false)

  const real = connectClient('claude-code', REPO_DIR, { home, env, platform: 'linux' })
  assert.equal(real.status, 'error')
  assert.equal(existsSync(`${claudePath}.corrupt.bak`), true)
  assert.equal(readFileSync(claudePath, 'utf8'), '{ invalid json !!!')

  const dryNew = connectClient('cursor', REPO_DIR, { home, env, platform: 'linux', dryRun: true })
  assert.equal(dryNew.status, 'would_install')
  assert.equal(existsSync(dryNew.configPath), false)
}))

test('syncClients connects only installed clients and supports project scope', () => withTempEnv(({ home, projectDir, env }) => {
  mkdirSync(join(home, '.cursor'), { recursive: true })
  mkdirSync(join(home, '.codex'), { recursive: true })

  const results = syncClients(REPO_DIR, { home, env, platform: 'linux' })
  assert.deepEqual(results.map(r => r.id).sort(), ['codex', 'cursor'])
  assert.ok(results.every(r => r.status === 'installed'))

  const projClaude = connectClient('claude-code', REPO_DIR, { home, env, platform: 'linux', scope: 'project', projectDir })
  assert.equal(projClaude.status, 'installed')
  assert.equal(projClaude.configPath, join(projectDir, '.mcp.json'))
  const projDesktop = connectClient('claude-desktop', REPO_DIR, { home, env, platform: 'linux', scope: 'project', projectDir })
  assert.equal(projDesktop.status, 'skipped')
}))

test('register-mcp.mjs preserves legacy 2-positional-arg mode', () => withTempEnv(async ({ root }) => {
  const cfgPath = join(root, 'legacy-mcp.json')
  const res = await runProcess(process.execPath, ['scripts/register-mcp.mjs', cfgPath, REPO_DIR], {
    cwd: REPO_DIR,
  })
  assert.equal(res.status, 0, res.stderr)
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
  assert.equal(cfg.mcpServers[SERVER_NAME].transport, 'stdio')
}))
