#!/usr/bin/env node
// 把 agent-model-router 合并写入 MCP 配置文件（存在则合并，先备份）
// 用法: node scripts/register-mcp.mjs <configPath> <routerDir>
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { isObject } from '../lib/context.mjs'

const [configPath, routerDir] = process.argv.slice(2)
if (!configPath || !routerDir) {
  console.error('用法: node register-mcp.mjs <configPath> <routerDir>')
  process.exit(1)
}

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
    console.error(`! 现有配置 JSON 无法解析，已备份为 ${configPath}.corrupt.bak，请人工处理后重试`)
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
console.log(`✓ ${existed ? '已更新' : '已注册'} agent-model-router → ${configPath}${existing ? '（备份 .bak）' : ''}`)
