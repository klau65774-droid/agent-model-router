// Zero-dependency AI client discovery, config inspection, and non-destructive MCP registration.
// Strictly read-only on secrets: never extracts, logs, or persists API keys, tokens, or env values.

import { randomUUID } from 'node:crypto'
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isObject } from './context.mjs'
import { modelIdentifier, publicLabel } from './metadata.mjs'

export const SERVER_NAME = 'agent-model-router'

function normalizePathForConfig(p) {
  return resolve(p).replace(/\\/g, '/')
}

function appDataBase(env, home, platform) {
  if (platform === 'win32') return env.APPDATA || join(home, 'AppData', 'Roaming')
  if (platform === 'darwin') return join(home, 'Library', 'Application Support')
  return env.XDG_CONFIG_HOME || join(home, '.config')
}

function vsCodeUserDir(env, home, platform) {
  return join(appDataBase(env, home, platform), 'Code', 'User')
}

function claudeDesktopConfigPath(env, home, platform) {
  if (platform === 'win32') return join(appDataBase(env, home, platform), 'Claude', 'claude_desktop_config.json')
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Claude', 'claude_desktop_config.json')
}

function traeConfigPath(env, home, platform) {
  return join(appDataBase(env, home, platform), 'Trae', 'User', 'mcp.json')
}

/**
 * Registry of supported AI coding/desktop clients and their native MCP config schemas.
 */
export const CLIENT_SPECS = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    category: 'cli',
    format: 'json',
    rootKey: 'mcpServers',
    entryStyle: 'standard',
    defaultProfile: 'claude',
    globalPath: ({ home }) => join(home, '.claude.json'),
    detectDirs: ({ home }) => [join(home, '.claude')],
    projectPath: ({ projectDir }) => join(projectDir, '.mcp.json'),
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    category: 'cli',
    format: 'toml',
    rootKey: 'mcp_servers',
    entryStyle: 'codex-toml',
    defaultProfile: 'openai',
    globalPath: ({ home }) => join(home, '.codex', 'config.toml'),
    detectDirs: ({ home }) => [join(home, '.codex')],
    projectPath: ({ projectDir }) => join(projectDir, '.codex', 'config.toml'),
  },
  {
    id: 'antigravity',
    name: 'Google Antigravity',
    category: 'ide',
    format: 'json',
    rootKey: 'mcpServers',
    entryStyle: 'standard',
    defaultProfile: 'all',
    globalPath: ({ home }) => join(home, '.gemini', 'config', 'mcp_config.json'),
    detectDirs: ({ home }) => [
      join(home, '.gemini', 'config'),
      join(home, '.gemini', 'antigravity'),
      join(home, '.gemini', 'antigravity-cli'),
    ],
    projectPath: ({ projectDir }) => join(projectDir, '.agents', 'mcp_config.json'),
  },
  {
    id: 'kimi-code',
    name: 'Kimi Code',
    category: 'cli',
    format: 'json',
    rootKey: 'mcpServers',
    entryStyle: 'kimi-stdio',
    defaultProfile: 'kimi',
    globalPath: ({ home }) => join(home, '.kimi-code', 'mcp.json'),
    detectDirs: ({ home }) => [join(home, '.kimi-code')],
    projectPath: ({ projectDir }) => join(projectDir, '.kimi-code', 'mcp.json'),
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    category: 'cli',
    format: 'json',
    rootKey: 'mcpServers',
    entryStyle: 'standard',
    defaultProfile: 'gemini',
    globalPath: ({ home }) => join(home, '.gemini', 'settings.json'),
    detectDirs: ({ home }) => [join(home, '.gemini')],
    projectPath: ({ projectDir }) => join(projectDir, '.gemini', 'settings.json'),
  },
  {
    id: 'qwen-code',
    name: 'Qwen Code',
    category: 'cli',
    format: 'json',
    rootKey: 'mcpServers',
    entryStyle: 'standard',
    defaultProfile: 'qwen',
    globalPath: ({ home }) => join(home, '.qwen', 'settings.json'),
    detectDirs: ({ home }) => [join(home, '.qwen')],
    projectPath: ({ projectDir }) => join(projectDir, '.qwen', 'settings.json'),
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    category: 'cli',
    format: 'jsonc',
    rootKey: 'mcp',
    entryStyle: 'opencode',
    defaultProfile: 'all',
    globalPath: ({ home, env }) => join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'opencode.json'),
    detectDirs: ({ home, env }) => [join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode')],
    projectPath: ({ projectDir }) => join(projectDir, 'opencode.json'),
  },
  {
    id: 'cursor',
    name: 'Cursor',
    category: 'ide',
    format: 'json',
    rootKey: 'mcpServers',
    entryStyle: 'standard',
    defaultProfile: 'all',
    globalPath: ({ home }) => join(home, '.cursor', 'mcp.json'),
    detectDirs: ({ home }) => [join(home, '.cursor')],
    projectPath: ({ projectDir }) => join(projectDir, '.cursor', 'mcp.json'),
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    category: 'ide',
    format: 'json',
    rootKey: 'mcpServers',
    entryStyle: 'standard',
    defaultProfile: 'all',
    globalPath: ({ home }) => join(home, '.codeium', 'windsurf', 'mcp_config.json'),
    detectDirs: ({ home }) => [join(home, '.codeium', 'windsurf')],
    projectPath: null,
  },
  {
    id: 'vscode',
    name: 'VS Code / Copilot',
    category: 'ide',
    format: 'jsonc',
    rootKey: 'servers',
    entryStyle: 'vscode-stdio',
    defaultProfile: 'all',
    globalPath: ({ env, home, platform }) => join(vsCodeUserDir(env, home, platform), 'mcp.json'),
    detectDirs: ({ env, home, platform }) => [vsCodeUserDir(env, home, platform)],
    projectPath: ({ projectDir }) => join(projectDir, '.vscode', 'mcp.json'),
  },
  {
    id: 'trae',
    name: 'Trae',
    category: 'ide',
    format: 'json',
    rootKey: 'mcpServers',
    entryStyle: 'standard',
    defaultProfile: 'cn',
    globalPath: ({ env, home, platform }) => traeConfigPath(env, home, platform),
    detectDirs: ({ env, home, platform }) => [dirname(traeConfigPath(env, home, platform))],
    projectPath: ({ projectDir }) => join(projectDir, '.trae', 'mcp.json'),
  },
  {
    id: 'cline',
    name: 'Cline',
    category: 'ide',
    format: 'json',
    rootKey: 'mcpServers',
    entryStyle: 'standard',
    defaultProfile: 'all',
    globalPath: ({ env, home, platform }) => join(
      vsCodeUserDir(env, home, platform), 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json',
    ),
    detectDirs: ({ env, home, platform }) => [
      join(vsCodeUserDir(env, home, platform), 'globalStorage', 'saoudrizwan.claude-dev'),
    ],
    projectPath: null,
  },
  {
    id: 'roo-code',
    name: 'Roo Code',
    category: 'ide',
    format: 'json',
    rootKey: 'mcpServers',
    entryStyle: 'standard',
    defaultProfile: 'all',
    globalPath: ({ env, home, platform }) => join(
      vsCodeUserDir(env, home, platform), 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings', 'mcp_settings.json',
    ),
    detectDirs: ({ env, home, platform }) => [
      join(vsCodeUserDir(env, home, platform), 'globalStorage', 'rooveterinaryinc.roo-cline'),
    ],
    projectPath: null,
  },
  {
    id: 'zed',
    name: 'Zed',
    category: 'ide',
    format: 'jsonc',
    rootKey: 'context_servers',
    entryStyle: 'zed',
    defaultProfile: 'all',
    globalPath: ({ home, env }) => join(env.XDG_CONFIG_HOME || join(home, '.config'), 'zed', 'settings.json'),
    detectDirs: ({ home, env }) => [join(env.XDG_CONFIG_HOME || join(home, '.config'), 'zed')],
    projectPath: ({ projectDir }) => join(projectDir, '.zed', 'settings.json'),
  },
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    category: 'desktop',
    format: 'json',
    rootKey: 'mcpServers',
    entryStyle: 'standard',
    defaultProfile: 'claude',
    globalPath: ({ env, home, platform }) => claudeDesktopConfigPath(env, home, platform),
    detectDirs: ({ env, home, platform }) => [dirname(claudeDesktopConfigPath(env, home, platform))],
    projectPath: null,
  },
]

export const SUPPORTED_CLIENT_IDS = CLIENT_SPECS.map(c => c.id)

/**
 * Infer default model profile from MCP `initialize` `clientInfo.name` or client ID.
 */
export function inferProfileFromClientInfo(clientName) {
  if (typeof clientName !== 'string' || !clientName.trim()) return null
  const s = clientName.toLowerCase()
  if (s.includes('antigravity')) return 'all'
  if (s.includes('claude')) return 'claude'
  if (s.includes('codex') || s.includes('openai')) return 'openai'
  if (s.includes('kimi') || s.includes('moonshot')) return 'kimi'
  if (s.includes('gemini')) return 'gemini'
  if (s.includes('qwen')) return 'qwen'
  if (s.includes('deepseek')) return 'deepseek'
  if (s.includes('trae') || s.includes('doubao')) return 'cn'
  if (/(?:cursor|windsurf|vscode|visual studio code|copilot|opencode|cline|roo|zed)/.test(s)) return 'all'
  return null
}

/**
 * Strip line/block comments and trailing commas from JSONC without touching string literals.
 */
export function parseJsonc(raw) {
  const text = String(raw ?? '').replace(/^\ufeff/u, '')
  let out = ''
  let i = 0
  let inStr = false
  let escaped = false
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (inStr) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inStr = false
      i++
      continue
    }
    if (ch === '"') {
      inStr = true
      out += ch
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    out += ch
    i++
  }
  // Remove trailing commas before } or ] outside strings
  let cleaned = ''
  inStr = false
  escaped = false
  for (let j = 0; j < out.length; j++) {
    const ch = out[j]
    if (inStr) {
      cleaned += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      cleaned += ch
      continue
    }
    if (ch === ',') {
      let k = j + 1
      while (k < out.length && /\s/.test(out[k])) k++
      if (out[k] === '}' || out[k] === ']') continue
    }
    cleaned += ch
  }
  const trimmed = cleaned.trim()
  if (!trimmed) return {}
  return JSON.parse(trimmed)
}

function tomlString(value) {
  return JSON.stringify(String(value))
}

function buildCodexTomlBlock(args) {
  const formattedArgs = args.map(tomlString).join(', ')
  return [
    `[mcp_servers.${SERVER_NAME}]`,
    'command = "node"',
    `args = [${formattedArgs}]`,
  ].join('\n')
}

const TOML_HEADER_RE = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/

function extractTomlModels(raw) {
  const models = []
  const lines = raw.split(/\r?\n/)
  let currentSection = ''
  for (const line of lines) {
    const header = line.match(TOML_HEADER_RE)
    if (header) {
      currentSection = header[1].trim()
      continue
    }
    const stripped = line.replace(/#.*$/, '').trim()
    if (!stripped) continue
    if (currentSection === '' || currentSection.startsWith('profiles.')) {
      const m = stripped.match(/^model\s*=\s*"([^"]+)"/)
      if (m && m[1].trim() && !models.includes(m[1].trim())) models.push(m[1].trim())
    }
  }
  return models
}

/**
 * Inspect a Codex TOML file for `[mcp_servers.agent-model-router]` and non-secret model hints.
 */
function inspectToml(raw, siblingDir = null) {
  const lines = raw.split(/\r?\n/)
  let currentSection = ''
  let registered = false
  let configuredProfile = null
  const otherServers = new Set()

  for (const line of lines) {
    const header = line.match(TOML_HEADER_RE)
    if (header) {
      currentSection = header[1].trim()
      if (currentSection === `mcp_servers.${SERVER_NAME}` || currentSection === `mcp_servers."${SERVER_NAME}"`) {
        registered = true
      } else if (currentSection.startsWith('mcp_servers.')) {
        const serverId = currentSection.slice('mcp_servers.'.length).split('.')[0].replace(/^["']|["']$/g, '')
        if (serverId) otherServers.add(serverId)
      }
      continue
    }
    const stripped = line.replace(/#.*$/, '').trim()
    if (!stripped) continue
    if (currentSection === `mcp_servers.${SERVER_NAME}` || currentSection === `mcp_servers."${SERVER_NAME}"`) {
      const profMatch = stripped.match(/"--profile"\s*,\s*"([^"]+)"/)
      if (profMatch) configuredProfile = profMatch[1]
    }
  }

  const declaredModels = extractTomlModels(raw)
  // Also scan Codex profile overlay files (~/.codex/<name>.config.toml) for non-secret `model = "..."`
  if (siblingDir && existsSync(siblingDir)) {
    try {
      for (const name of readdirSync(siblingDir)) {
        if (!name.endsWith('.config.toml') || name === 'config.toml') continue
        const overlayRaw = readFileSync(join(siblingDir, name), 'utf8')
        for (const m of extractTomlModels(overlayRaw)) {
          if (!declaredModels.includes(m)) declaredModels.push(m)
        }
      }
    } catch {
      // Fail-open on unreadable sibling directory
    }
  }

  return {
    valid: true,
    registered,
    configuredProfile,
    existingServersCount: otherServers.size,
    modelHint: declaredModels[0] ?? null,
    declaredModels,
  }
}

/**
 * Non-destructively upsert or remove `[mcp_servers.agent-model-router]` in a TOML document,
 * preserving all unrelated tables, keys, and comments verbatim.
 */
function updateCodexToml(raw, blockOrNull) {
  const lines = raw ? raw.split(/\r?\n/) : []
  const targetNames = new Set([`mcp_servers.${SERVER_NAME}`, `mcp_servers."${SERVER_NAME}"`])
  const out = []
  let skipping = false
  let replaced = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const header = line.match(TOML_HEADER_RE)
    if (header) {
      const section = header[1].trim()
      const isTarget = targetNames.has(section) ||
        section.startsWith(`mcp_servers.${SERVER_NAME}.`) ||
        section.startsWith(`mcp_servers."${SERVER_NAME}".`)
      if (isTarget) {
        if (!replaced && blockOrNull) {
          out.push(...blockOrNull.split('\n'))
          replaced = true
        }
        skipping = true
        continue
      }
      if (skipping) skipping = false
    }
    if (!skipping) out.push(line)
  }

  if (!replaced && blockOrNull) {
    while (out.length && out[out.length - 1].trim() === '') out.pop()
    if (out.length) out.push('')
    out.push(...blockOrNull.split('\n'))
  }
  const joined = out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
  return joined ? joined + '\n' : ''
}

function inferProfileFromModelHint(modelName) {
  if (typeof modelName !== 'string' || !modelName.trim()) return null
  const s = modelName.toLowerCase()
  if (s.includes('claude')) return 'claude'
  if (s.includes('gpt') || /^o[1-9]/.test(s) || s.includes('codex')) return 'openai'
  if (s.includes('gemini')) return 'gemini'
  if (s.includes('kimi')) return 'kimi'
  if (s.includes('deepseek')) return 'deepseek'
  if (s.includes('qwen')) return 'qwen'
  if (s.includes('glm')) return 'glm'
  if (s.includes('minimax')) return 'minimax'
  if (s.includes('doubao') || s.includes('seed')) return 'doubao'
  if (s.includes('grok')) return 'xai'
  return null
}

function buildEntryArgs(routerDir, clientId, profile) {
  const serverPath = normalizePathForConfig(join(routerDir, 'mcp-server.mjs'))
  const args = [serverPath]
  if (profile) args.push('--profile', profile)
  if (clientId) args.push('--client', clientId)
  return args
}

export function buildServerEntry(spec, routerDir, profile) {
  const args = buildEntryArgs(routerDir, spec.id, profile)
  return formatServerEntry(spec, args)
}

// Only CLI output uses placeholders. Installed entries still need the resolved server path.
export function publicClientResult(entry) {
  const row = { ...entry }
  for (const key of ['configPath', 'backupPath']) if (row[key]) row[key] = '[local]'
  for (const key of ['profile', 'configuredProfile']) if (key in row) row[key] = publicLabel(row[key])
  for (const key of ['model', 'previousModel']) if (row[key] && !modelIdentifier(row[key])) row[key] = '[redacted]'
  if (row.previousEffort && !['low', 'medium', 'high', 'max', 'xhigh'].includes(row.previousEffort)) row.previousEffort = '[redacted]'
  if (row.declaredModels) row.declaredModels = row.declaredModels.filter(modelIdentifier)
  if (row.preview) {
    const spec = CLIENT_SPECS.find(c => c.id === row.id)
    const args = ['<router>/mcp-server.mjs']
    if (row.profile) args.push('--profile', row.profile)
    args.push('--client', row.id)
    row.preview = formatServerEntry(spec, args)
  }
  return row
}

function formatServerEntry(spec, args) {
  switch (spec.entryStyle) {
    case 'kimi-stdio':
      return { transport: 'stdio', command: 'node', args }
    case 'vscode-stdio':
      return { type: 'stdio', command: 'node', args }
    case 'opencode':
      return { type: 'local', command: ['node', ...args], enabled: true }
    case 'zed':
      return { command: { path: 'node', args } }
    case 'codex-toml':
      return buildCodexTomlBlock(args)
    case 'standard':
    default:
      return { command: 'node', args }
  }
}

function extractProfileFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  const args = Array.isArray(entry.args)
    ? entry.args
    : Array.isArray(entry.command)
      ? entry.command
      : Array.isArray(entry.command?.args)
        ? entry.command.args
        : []
  const idx = args.indexOf('--profile')
  return idx >= 0 && typeof args[idx + 1] === 'string' ? args[idx + 1] : null
}

function pushUniqueModel(list, value) {
  if (typeof value !== 'string') return
  const trimmed = value.trim()
  if (trimmed && !list.includes(trimmed)) list.push(trimmed)
}

function extractJsonDeclaredModels(cfg) {
  const models = []
  pushUniqueModel(models, cfg.model)
  pushUniqueModel(models, cfg.defaultModel)
  if (Array.isArray(cfg.availableModels)) {
    for (const item of cfg.availableModels) pushUniqueModel(models, item)
  }
  if (Array.isArray(cfg.models)) {
    for (const item of cfg.models) {
      if (typeof item === 'string') pushUniqueModel(models, item)
      else if (item && typeof item === 'object') pushUniqueModel(models, item.id ?? item.model)
    }
  } else if (cfg.models && typeof cfg.models === 'object') {
    for (const key of Object.keys(cfg.models)) pushUniqueModel(models, key)
  }
  if (cfg.provider && typeof cfg.provider === 'object' && !Array.isArray(cfg.provider)) {
    for (const prov of Object.values(cfg.provider)) {
      if (prov && typeof prov === 'object' && prov.models && typeof prov.models === 'object') {
        for (const key of Object.keys(prov.models)) pushUniqueModel(models, key)
      }
    }
  }
  return models
}

function inspectJsonObject(cfg, spec) {
  if (!isObject(cfg) || (Object.hasOwn(cfg, spec.rootKey) && !isObject(cfg[spec.rootKey]))) {
    return { valid: false, registered: false, configuredProfile: null, existingServersCount: 0, modelHint: null, declaredModels: [] }
  }
  const map = cfg[spec.rootKey]
  const validMap = map && typeof map === 'object' && !Array.isArray(map) ? map : {}
  const entry = Object.hasOwn(validMap, SERVER_NAME) ? validMap[SERVER_NAME] : null
  const otherKeys = Object.keys(validMap).filter(k => k !== SERVER_NAME)
  const declaredModels = extractJsonDeclaredModels(cfg)
  return {
    valid: true,
    registered: Boolean(entry),
    configuredProfile: extractProfileFromEntry(entry),
    existingServersCount: otherKeys.length,
    modelHint: declaredModels[0] ?? null,
    declaredModels,
  }
}

function resolveEnvOptions(options = {}) {
  return {
    home: options.home ?? homedir(),
    env: options.env ?? process.env,
    platform: options.platform ?? process.platform,
    scope: options.scope ?? 'global',
    projectDir: options.projectDir ? resolve(options.projectDir) : process.cwd(),
  }
}

function resolveClientConfigPath(spec, ctx) {
  if (ctx.scope === 'project') {
    return spec.projectPath ? spec.projectPath(ctx) : null
  }
  return spec.globalPath(ctx)
}

/**
 * Inspect all (or selected) AI clients on the local machine.
 * Purely read-only; never exposes env/secret values from any client config.
 */
export function inspectClients(options = {}) {
  const ctx = resolveEnvOptions(options)
  const filter = options.clients ? new Set(options.clients) : null
  const results = []

  for (const spec of CLIENT_SPECS) {
    if (filter && !filter.has(spec.id)) continue
    const configPath = resolveClientConfigPath(spec, ctx)
    if (!configPath) {
      results.push({
        id: spec.id,
        name: spec.name,
        category: spec.category,
        scope: ctx.scope,
        supportedInScope: false,
        installed: false,
        configPath: null,
        configExists: false,
        format: spec.format,
        valid: true,
        registered: false,
        configuredProfile: null,
        existingServersCount: 0,
        declaredModels: [],
        defaultProfile: spec.defaultProfile,
        inferredProfile: spec.defaultProfile,
      })
      continue
    }

    const configExists = existsSync(configPath)
    const dirExists = ctx.scope === 'project'
      ? existsSync(dirname(configPath)) && dirname(configPath) !== ctx.projectDir
      : spec.detectDirs(ctx).some(d => existsSync(d))
    const installed = configExists || dirExists

    let inspected = {
      valid: true,
      registered: false,
      configuredProfile: null,
      existingServersCount: 0,
      modelHint: null,
      declaredModels: [],
    }
    if (configExists) {
      try {
        const raw = readFileSync(configPath, 'utf8')
        if (spec.format === 'toml') {
          inspected = inspectToml(raw, ctx.scope === 'global' ? dirname(configPath) : null)
        } else {
          const parsed = spec.format === 'jsonc' ? parseJsonc(raw) : JSON.parse(raw.replace(/^\ufeff/u, ''))
          inspected = inspectJsonObject(parsed, spec)
        }
      } catch {
        inspected.valid = false
      }
    }

    const inferredProfile = inferProfileFromModelHint(inspected.modelHint) ?? spec.defaultProfile
    results.push({
      id: spec.id,
      name: spec.name,
      category: spec.category,
      scope: ctx.scope,
      supportedInScope: true,
      installed,
      configPath,
      configExists,
      format: spec.format,
      valid: inspected.valid,
      registered: inspected.registered,
      configuredProfile: inspected.configuredProfile,
      existingServersCount: inspected.existingServersCount,
      declaredModels: inspected.declaredModels ?? [],
      defaultProfile: spec.defaultProfile,
      inferredProfile,
    })
  }
  return results
}

function assertWritableRegularFile(filePath) {
  let st
  try {
    st = lstatSync(filePath)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error('Refusing to write non-regular file')
  }
}

function atomicWrite(filePath, content, existed) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
  if (!existed && process.platform !== 'win32') {
    try { chmodSync(tmp, 0o600) } catch {}
  }
  renameSync(tmp, filePath)
}

/**
 * Safely register or update `agent-model-router` in a single client's config file.
 */
export function connectClient(clientId, routerDir, options = {}) {
  const spec = CLIENT_SPECS.find(c => c.id === clientId)
  if (!spec) throw new TypeError(`Unknown client: ${clientId}`)
  const ctx = resolveEnvOptions(options)
  const configPath = resolveClientConfigPath(spec, ctx)
  if (!configPath) {
    return { id: spec.id, name: spec.name, status: 'skipped', reason: `不支持 ${ctx.scope} 级别配置` }
  }

  const [info] = inspectClients({ ...options, clients: [clientId] })
  const profile = options.profile ?? info.inferredProfile ?? spec.defaultProfile
  const existed = existsSync(configPath)
  let nextContent = ''
  let wasRegistered = false

  if (spec.format === 'toml') {
    const raw = existed ? readFileSync(configPath, 'utf8') : ''
    wasRegistered = inspectToml(raw).registered
    const block = buildServerEntry(spec, routerDir, profile)
    nextContent = updateCodexToml(raw, block)
  } else {
    let cfg = {}
    if (existed) {
      const raw = readFileSync(configPath, 'utf8')
      try {
        cfg = spec.format === 'jsonc' ? parseJsonc(raw) : JSON.parse(raw.replace(/^\ufeff/u, ''))
        if (!isObject(cfg) || (Object.hasOwn(cfg, spec.rootKey) && !isObject(cfg[spec.rootKey]))) {
          throw new TypeError('MCP config and server map must be objects')
        }
      } catch {
        if (!options.dryRun) {
          copyFileSync(configPath, `${configPath}.corrupt.bak`)
        }
        return {
          id: spec.id,
          name: spec.name,
          configPath,
          status: 'error',
          reason: `现有配置文件解析失败${options.dryRun ? '' : '，已备份为 .corrupt.bak'}`,
        }
      }
    }
    cfg[spec.rootKey] ??= {}
    wasRegistered = Object.hasOwn(cfg[spec.rootKey], SERVER_NAME)
    cfg[spec.rootKey][SERVER_NAME] = buildServerEntry(spec, routerDir, profile)
    nextContent = JSON.stringify(cfg, null, 2) + '\n'
  }

  if (options.dryRun) {
    return {
      id: spec.id,
      name: spec.name,
      configPath,
      profile,
      status: wasRegistered ? 'would_update' : 'would_install',
      preview: buildServerEntry(spec, routerDir, profile),
    }
  }

  assertWritableRegularFile(configPath)
  if (existed) copyFileSync(configPath, `${configPath}.bak`)
  atomicWrite(configPath, nextContent, existed)
  return {
    id: spec.id,
    name: spec.name,
    configPath,
    profile,
    backupPath: existed ? `${configPath}.bak` : null,
    status: wasRegistered ? 'updated' : 'installed',
  }
}

/**
 * Safely remove `agent-model-router` from a single client's config file.
 */
export function disconnectClient(clientId, options = {}) {
  const spec = CLIENT_SPECS.find(c => c.id === clientId)
  if (!spec) throw new TypeError(`Unknown client: ${clientId}`)
  const ctx = resolveEnvOptions(options)
  const configPath = resolveClientConfigPath(spec, ctx)
  if (!configPath || !existsSync(configPath)) {
    return { id: spec.id, name: spec.name, configPath, status: 'not_found' }
  }

  let nextContent = ''
  if (spec.format === 'toml') {
    const raw = readFileSync(configPath, 'utf8')
    if (!inspectToml(raw).registered) {
      return { id: spec.id, name: spec.name, configPath, status: 'not_registered' }
    }
    nextContent = updateCodexToml(raw, null)
  } else {
    const raw = readFileSync(configPath, 'utf8')
    let cfg
    try {
      cfg = spec.format === 'jsonc' ? parseJsonc(raw) : JSON.parse(raw.replace(/^\ufeff/u, ''))
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('root must be object')
    } catch {
      return { id: spec.id, name: spec.name, configPath, status: 'error', reason: '现有配置文件解析失败，未修改' }
    }
    if (!cfg[spec.rootKey] || !Object.hasOwn(cfg[spec.rootKey], SERVER_NAME)) {
      return { id: spec.id, name: spec.name, configPath, status: 'not_registered' }
    }
    delete cfg[spec.rootKey][SERVER_NAME]
    nextContent = JSON.stringify(cfg, null, 2) + '\n'
  }

  if (options.dryRun) {
    return { id: spec.id, name: spec.name, configPath, status: 'would_remove' }
  }

  assertWritableRegularFile(configPath)
  copyFileSync(configPath, `${configPath}.bak`)
  atomicWrite(configPath, nextContent, true)
  return { id: spec.id, name: spec.name, configPath, backupPath: `${configPath}.bak`, status: 'removed' }
}

/**
 * Batch connect detected (or explicitly selected) AI clients.
 */
export function syncClients(routerDir, options = {}) {
  const inspected = inspectClients(options)
  const explicit = Array.isArray(options.clients) && options.clients.length > 0
  const targets = explicit
    ? inspected.filter(c => c.supportedInScope)
    : inspected.filter(c => c.supportedInScope && c.installed)

  return targets.map(c => connectClient(c.id, routerDir, {
    ...options,
    clients: undefined,
  }))
}

function upsertTopLevelTomlKey(raw, key, value) {
  const lines = raw ? raw.split(/\r?\n/) : []
  const keyRe = new RegExp(`^\\s*${key}\\s*=`)
  let firstSectionIdx = lines.length
  let existingIdx = -1

  for (let i = 0; i < lines.length; i++) {
    if (TOML_HEADER_RE.test(lines[i])) {
      firstSectionIdx = i
      break
    }
    if (keyRe.test(lines[i])) {
      existingIdx = i
      break
    }
  }

  const formatted = `${key} = ${tomlString(value)}`
  if (existingIdx >= 0) {
    lines[existingIdx] = formatted
  } else {
    lines.splice(firstSectionIdx, 0, formatted)
  }
  const joined = lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
  return joined ? joined + '\n' : ''
}

function removeTopLevelTomlKey(raw, key) {
  const lines = raw ? raw.split(/\r?\n/) : []
  const keyRe = new RegExp(`^\\s*${key}\\s*=`)
  let inTopLevel = true
  const out = []
  for (const line of lines) {
    if (TOML_HEADER_RE.test(line)) inTopLevel = false
    if (inTopLevel && keyRe.test(line)) continue
    out.push(line)
  }
  const joined = out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
  return joined ? joined + '\n' : ''
}

function readTopLevelTomlKey(raw, key) {
  const lines = raw ? raw.split(/\r?\n/) : []
  const keyRe = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]+)"`)
  for (const line of lines) {
    if (TOML_HEADER_RE.test(line)) break
    const stripped = line.replace(/#.*$/, '').trim()
    const m = stripped.match(keyRe)
    if (m) return m[1]
  }
  return null
}

/**
 * Zero-context hard lock for OpenAI Codex CLI: pins top-level `model` and `model_reasoning_effort`
 * in ~/.codex/config.toml (or project .codex/config.toml) without injecting any Skill or prompt context.
 */
export function lockCodexConfig({ model, effort = 'high', ...options } = {}) {
  if (typeof model !== 'string' || !model.trim()) {
    throw new TypeError('model is required to lock Codex config')
  }
  const validEfforts = ['low', 'medium', 'high', 'xhigh', 'max']
  if (effort !== null && effort !== undefined && !validEfforts.includes(effort)) {
    throw new TypeError(`effort must be one of: ${validEfforts.join(', ')}`)
  }
  const spec = CLIENT_SPECS.find(c => c.id === 'codex')
  const ctx = resolveEnvOptions(options)
  const configPath = resolveClientConfigPath(spec, ctx)
  const existed = existsSync(configPath)
  const raw = existed ? readFileSync(configPath, 'utf8') : ''
  const previousModel = readTopLevelTomlKey(raw, 'model')
  const previousEffort = readTopLevelTomlKey(raw, 'model_reasoning_effort')

  if (options.dryRun) {
    return {
      id: 'codex',
      name: spec.name,
      configPath,
      model: model.trim(),
      effort,
      previousModel,
      previousEffort,
      status: 'would_lock',
    }
  }

  let next = upsertTopLevelTomlKey(raw, 'model', model.trim())
  if (effort) next = upsertTopLevelTomlKey(next, 'model_reasoning_effort', effort)
  assertWritableRegularFile(configPath)
  if (existed) copyFileSync(configPath, `${configPath}.bak`)
  atomicWrite(configPath, next, existed)
  return {
    id: 'codex',
    name: spec.name,
    configPath,
    backupPath: existed ? `${configPath}.bak` : null,
    model: model.trim(),
    effort,
    previousModel,
    previousEffort,
    status: 'locked',
  }
}

/**
 * Remove Codex reasoning-effort lock or restore the previous `.bak` backup file.
 */
export function unlockCodexConfig({ restoreBackup = false, ...options } = {}) {
  const spec = CLIENT_SPECS.find(c => c.id === 'codex')
  const ctx = resolveEnvOptions(options)
  const configPath = resolveClientConfigPath(spec, ctx)
  const backupPath = `${configPath}.bak`

  if (restoreBackup) {
    if (!existsSync(backupPath)) {
      return { id: 'codex', name: spec.name, configPath, status: 'backup_not_found' }
    }
    if (options.dryRun) {
      return { id: 'codex', name: spec.name, configPath, backupPath, status: 'would_restore' }
    }
    assertWritableRegularFile(configPath)
    const restored = readFileSync(backupPath, 'utf8')
    atomicWrite(configPath, restored, existsSync(configPath))
    return { id: 'codex', name: spec.name, configPath, backupPath, status: 'restored' }
  }

  if (!existsSync(configPath)) {
    return { id: 'codex', name: spec.name, configPath, status: 'not_found' }
  }
  const raw = readFileSync(configPath, 'utf8')
  const next = removeTopLevelTomlKey(raw, 'model_reasoning_effort')
  if (options.dryRun) {
    return { id: 'codex', name: spec.name, configPath, status: 'would_unlock' }
  }
  assertWritableRegularFile(configPath)
  copyFileSync(configPath, backupPath)
  atomicWrite(configPath, next, true)
  return { id: 'codex', name: spec.name, configPath, backupPath, status: 'unlocked' }
}
