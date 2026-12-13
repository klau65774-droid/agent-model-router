#!/usr/bin/env node
// 把 agent-model-router 合并写入各 AI 客户端的原生 MCP 配置文件（存在则合并，先备份）
//
// 多客户端模式（推荐）：
//   node scripts/register-mcp.mjs --list [--scope global|project] [--json]
//   node scripts/register-mcp.mjs --auto [--scope global|project] [--dry-run] [--json]
//   node scripts/register-mcp.mjs --clients claude-code,codex,cursor [--profile all] [--dry-run]
//   node scripts/register-mcp.mjs --uninstall [--clients codex] [--dry-run]
//
// 兼容旧版单文件模式：
//   node scripts/register-mcp.mjs <configPath> <routerDir>
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { isObject } from '../lib/context.mjs'
import { fileURLToPath } from 'node:url'
import {
  publicClientResult, disconnectClient,
  inspectClients,
  SUPPORTED_CLIENT_IDS,
  syncClients,
} from '../lib/clients.mjs'

const DEFAULT_ROUTER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function runLegacyRegister(configPath, routerDir) {
  const serverEntry = {
    transport: 'stdio',
    command: 'node',
    args: [resolve(routerDir, 'mcp-server.mjs')],
  }

  let cfg = { mcpServers: {} }
  const existing = existsSync(configPath)
  if (existing) {
    const raw = readFileSync(configPath, 'utf8')
    try {
      cfg = JSON.parse(raw.replace(/^\ufeff/u, ''))
    } catch {
      // 已有文件但 JSON 损坏：备份后报错退出，不破坏用户配置
      copyFileSync(configPath, configPath + '.corrupt.bak')
      console.error(`! 现有配置 JSON 无法解析，已备份为 .corrupt.bak，请人工处理后重试`)
      process.exit(1)
    }
  }
  if (!isObject(cfg) || (cfg.mcpServers != null && !isObject(cfg.mcpServers))) {
    console.error('! 现有 MCP 配置根节点和 mcpServers 必须是对象')
    process.exit(1)
  }

  if (existing) copyFileSync(configPath, configPath + '.bak')
  cfg.mcpServers ??= {}
  const existed = Boolean(cfg.mcpServers['agent-model-router'])
  cfg.mcpServers['agent-model-router'] = serverEntry

  mkdirSync(dirname(configPath), { recursive: true })
  const tmp = `${configPath}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    renameSync(tmp, configPath)
  } finally {
    rmSync(tmp, { force: true })
  }
  console.log(`✓ ${existed ? '已更新' : '已注册'} agent-model-router${existing ? '（备份 .bak）' : ''}`)
}

function parseCliArgs(argv) {
  const opts = {
    mode: null,
    clients: null,
    scope: 'global',
    projectDir: process.cwd(),
    profile: undefined,
    routerDir: DEFAULT_ROUTER_DIR,
    dryRun: false,
    json: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--list' || a === '--inspect') opts.mode = 'inspect'
    else if (a === '--auto') opts.mode = 'connect'
    else if (a === '--uninstall') opts.mode = 'uninstall'
    else if (a === '--dry-run') opts.dryRun = true
    else if (a === '--json') opts.json = true
    else if (a === '--clients') {
      const val = argv[++i]
      if (!val || val.startsWith('--')) throw new TypeError('Missing value for --clients')
      opts.clients = val.split(',').map(s => s.trim()).filter(Boolean)
      for (const id of opts.clients) {
        if (!SUPPORTED_CLIENT_IDS.includes(id)) {
          throw new TypeError(`Unknown client. Supported: ${SUPPORTED_CLIENT_IDS.join(', ')}`)
        }
      }
      if (!opts.mode) opts.mode = 'connect'
    } else if (a === '--scope') {
      const val = argv[++i]
      if (val !== 'global' && val !== 'project') throw new TypeError('--scope must be global or project')
      opts.scope = val
    } else if (a === '--project-dir') {
      const val = argv[++i]
      if (!val || val.startsWith('--')) throw new TypeError('Missing value for --project-dir')
      opts.projectDir = resolve(val)
    } else if (a === '--profile') {
      const val = argv[++i]
      if (!val || val.startsWith('--')) throw new TypeError('Missing value for --profile')
      opts.profile = val
    } else if (a === '--router-dir') {
      const val = argv[++i]
      if (!val || val.startsWith('--')) throw new TypeError('Missing value for --router-dir')
      opts.routerDir = resolve(val)
    } else {
      throw new TypeError('Unknown option')
    }
  }
  return opts
}

function formatInspectTable(rows) {
  const lines = ['AI 客户端检测结果（只读，不读取任何密钥/env）：']
  for (const r of rows) {
    const installTag = r.installed ? '已检测' : '未安装'
    const mcpTag = !r.valid ? '配置损坏' : r.registered ? `已接入(profile=${r.configuredProfile ?? 'auto'})` : '未接入'
    const scopeNote = r.supportedInScope ? (r.configPath ?? '-') : `不支持 ${r.scope} 级`
    lines.push(`  - ${r.id.padEnd(15)} ${r.name.padEnd(20)} [${installTag}] [${mcpTag}] 推荐库=${r.inferredProfile} 已有MCP=${r.existingServersCount}  ${scopeNote}`)
  }
  const installedCount = rows.filter(r => r.installed).length
  const registeredCount = rows.filter(r => r.registered).length
  lines.push(`汇总：支持 ${rows.length} 款，本机检测到 ${installedCount} 款，已接入 ${registeredCount} 款。`)
  return lines.join('\n')
}

function formatActionResults(results, actionLabel) {
  if (!results.length) return `未发现需要${actionLabel}的目标客户端。可先运行 --list 查看本机状态，或用 --clients 指定客户端。`
  const lines = []
  for (const r of results) {
    const icon = r.status === 'error' ? '✗' : r.status === 'skipped' || r.status === 'not_found' || r.status === 'not_registered' ? '-' : '✓'
    const extra = r.reason ? `（${r.reason}）` : r.profile ? `（profile=${r.profile}${r.backupPath ? '，已备份 .bak' : ''}）` : ''
    lines.push(`${icon} [${r.status}] ${r.name} (${r.id}) → ${r.configPath ?? '-'}${extra}`)
  }
  return lines.join('\n')
}

const argv = process.argv.slice(2)
if (argv.length === 0) {
  console.error(
    '用法:\n' +
    '  node scripts/register-mcp.mjs --list [--scope global|project] [--json]\n' +
    '  node scripts/register-mcp.mjs --auto [--scope global|project] [--dry-run] [--json]\n' +
    '  node scripts/register-mcp.mjs --clients claude-code,codex,cursor [--profile all] [--dry-run]\n' +
    '  node scripts/register-mcp.mjs --uninstall [--clients codex] [--dry-run]\n' +
    '  node scripts/register-mcp.mjs <configPath> <routerDir>  (兼容旧版单文件模式)'
  )
  process.exit(1)
}

if (argv.length === 2 && !argv[0].startsWith('--') && !argv[1].startsWith('--')) {
  try { runLegacyRegister(argv[0], argv[1]) } catch {
    console.error('Unable to update local registration')
    process.exit(1)
  }
  process.exit(0)
}

try {
  const opts = parseCliArgs(argv)
  if (!opts.mode) throw new TypeError('Specify one of --list, --auto, --clients, or --uninstall')
  const common = {
    scope: opts.scope,
    projectDir: opts.projectDir,
    clients: opts.clients ?? undefined,
    profile: opts.profile,
    dryRun: opts.dryRun,
  }

  if (opts.mode === 'inspect') {
    const rows = inspectClients(common).map(publicClientResult)
    console.log(opts.json ? JSON.stringify(rows, null, 2) : formatInspectTable(rows))
    process.exit(0)
  }

  if (opts.mode === 'connect') {
    const results = syncClients(opts.routerDir, common).map(publicClientResult)
    console.log(opts.json ? JSON.stringify(results, null, 2) : formatActionResults(results, '接入'))
    const hasError = results.some(r => r.status === 'error')
    process.exit(hasError ? 1 : 0)
  }

  if (opts.mode === 'uninstall') {
    const targets = opts.clients ?? inspectClients(common).filter(c => c.registered).map(c => c.id)
    const results = targets.map(id => disconnectClient(id, common)).map(publicClientResult)
    console.log(opts.json ? JSON.stringify(results, null, 2) : formatActionResults(results, '移除'))
    const hasError = results.some(r => r.status === 'error')
    process.exit(hasError ? 1 : 0)
  }
} catch (error) {
  console.error(`[register-mcp] ${error.code ? 'Local operation failed' : error.message}`)
  process.exit(1)
}
