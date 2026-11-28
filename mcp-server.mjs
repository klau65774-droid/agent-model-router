#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────
// agent-model-router · MCP server（零依赖，stdio，换行分隔 JSON-RPC）
// 暴露工具：
//   route_prompt      — 输入提示词，返回模型 + 思考强度推荐（完整决策报告）
//   list_models       — 列出当前模型库（含完整能力、价格与协议元数据）
//   record_feedback   — 为本地路由记录追加执行结果或偏好
//   get_routing_stats — 汇总本地反馈日志的成功率、成本与延迟统计
//   explain_route     — 拆解候选模型过滤原因、评分组成与门控变化
// ─────────────────────────────────────────────────────────────────
import { createInterface } from 'node:readline'
import { availableProfiles, decide, explainRoute, modelsFor, readConfig } from './router.mjs'
import { CONTEXT_SCHEMA, isObject } from './lib/context.mjs'
import { feedbackLogPath, FEEDBACK_SCHEMA, readFeedbackLog, recordFeedback, recordRoute } from './lib/feedback.mjs'
import { executionSummary } from './eval/evaluate.mjs'

const SERVER_INFO = { name: 'agent-model-router', version: '2.0.0' }
const PROTOCOL_VERSION = '2024-11-05'
const PROFILES = availableProfiles()
const PRESETS = ['quality', 'balanced', 'budget', 'speed']

function loadServerConfig(args) {
  if (args.length === 0) return {}
  if (args.length !== 2 || args[0] !== '--config') throw new TypeError('Use mcp-server.mjs [--config path]')
  return readConfig(args[1])
}

let config
try {
  config = loadServerConfig(process.argv.slice(2))
} catch (error) {
  console.error(`[model-router] ${error.message}`)
  process.exit(1)
}

const TOOLS = [
  {
    name: 'route_prompt',
    description:
      '本地路由建议，包含主/次任务画像、候选评分、可选经验贝叶斯校准与 HOLD 变化。提供 prompt 或结构化目标；record 为 true 时返回用于反馈的 routeId。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '用户的原始提示词 / 任务描述' },
        profile: { type: 'string', enum: PROFILES, description: `模型库：${PROFILES.join(' / ')}（默认 kimi）` },
        preset: { type: 'string', enum: PRESETS, description: '决策偏好，默认 balanced' },
        context: CONTEXT_SCHEMA,
        record: { type: 'boolean', default: false },
        calibrate: { type: 'boolean', default: false, description: '是否启用本地反馈日志的经验贝叶斯校准' },
      },
    },
  },
  {
    name: 'list_models',
    description: '列出指定模型库中的全部模型及其能力分、价格、Provider、协议与思考控制方式。',
    inputSchema: {
      type: 'object',
      properties: {
        profile: { type: 'string', enum: PROFILES, description: `模型库：${PROFILES.join(' / ')}（默认 kimi）` },
      },
    },
  },
  {
    name: 'record_feedback',
    description: '为已记录的 routeId 写入本地执行结果或采纳偏好。指标须注明 measured、estimated 或 missing。',
    inputSchema: FEEDBACK_SCHEMA,
  },
  {
    name: 'get_routing_stats',
    description: '汇总本地反馈日志中各策略版本的执行次数、成功率、平均实测成本与 P50/P95 延迟，支持按最近天数或起始时间筛选。',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', minimum: 0.01, description: '仅统计最近 N 天内的记录' },
        since: { type: 'string', description: '起始 ISO 时间戳（可选）' },
        policyVersion: { type: 'string', description: '按策略版本筛选（可选）' },
      },
    },
  },
  {
    name: 'explain_route',
    description: '解释指定提示词的路由决策过程：主/次任务画像依据、候选模型评分拆解、过滤原因以及 HOLD 门控变化。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '用户的原始提示词 / 任务描述' },
        profile: { type: 'string', enum: PROFILES, description: `模型库：${PROFILES.join(' / ')}（默认 kimi）` },
        preset: { type: 'string', enum: PRESETS, description: '决策偏好，默认 balanced' },
        context: CONTEXT_SCHEMA,
        calibrate: { type: 'boolean', default: false, description: '是否启用本地反馈日志的经验贝叶斯校准' },
      },
    },
  },
]

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}
function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n')
}

function textResult(obj) {
  return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] }
}

function validateProfile(profile) {
  if (profile === undefined) return undefined
  if (typeof profile !== 'string' || !PROFILES.includes(profile)) {
    throw new TypeError(`profile must be one of: ${PROFILES.join(', ')}`)
  }
  return profile
}

function validatePreset(preset) {
  if (preset === undefined) return undefined
  if (typeof preset !== 'string' || !PRESETS.includes(preset)) {
    throw new TypeError(`preset must be one of: ${PRESETS.join(', ')}`)
  }
  return preset
}

function handle(msg) {
  if (!isObject(msg)) return
  const { id, method, params } = msg
  if (typeof method !== 'string') {
    if (id !== undefined) replyError(id, -32600, 'invalid request')
    return
  }
  switch (method) {
    case 'initialize':
      if (params !== undefined && !isObject(params)) return replyError(id, -32602, 'initialize params must be an object')
      if (params?.protocolVersion !== undefined && typeof params.protocolVersion !== 'string') {
        return replyError(id, -32602, 'protocolVersion must be a string')
      }
      reply(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO })
      break
    case 'notifications/initialized':
    case 'initialized':
      break
    case 'ping':
      reply(id, {})
      break
    case 'tools/list':
      if (params !== undefined) {
        if (!isObject(params)) return replyError(id, -32602, 'tools/list params must be an object')
        if (params.cursor !== undefined) return replyError(id, -32602, 'pagination cursor is not supported')
      }
      reply(id, { tools: TOOLS })
      break
    case 'tools/call': {
      try {
        if (!isObject(params) || typeof params.name !== 'string') return replyError(id, -32602, 'tool name must be a string')
        const name = params.name
        const a = params.arguments ?? {}
        if (!isObject(a)) return replyError(id, -32602, 'tool arguments must be an object')
        if (name === 'route_prompt') {
          if (a.prompt !== undefined && typeof a.prompt !== 'string') throw new TypeError('prompt must be a string')
          if (!a.prompt?.trim() && !a.context?.goal && !a.context?.taskType) throw new TypeError('provide a prompt or a structured goal')
          if (a.record !== undefined && typeof a.record !== 'boolean') throw new TypeError('record must be a boolean')
          if (a.calibrate !== undefined && typeof a.calibrate !== 'boolean') throw new TypeError('calibrate must be a boolean')
          const profile = validateProfile(a.profile) ?? config.profile
          const preset = validatePreset(a.preset) ?? config.preset
          const report = decide(a.prompt, {
            profile,
            preset,
            models: config.models,
            context: a.context,
            calibrationLogPath: a.calibrate ? feedbackLogPath() : null,
          })
          reply(id, textResult(a.record ? recordRoute(report, { entrypoint: 'mcp' }) : report))
        } else if (name === 'list_models') {
          const profile = validateProfile(a.profile) ?? config.profile
          const models = config.models ?? modelsFor(profile)
          reply(id, textResult(models.map(m => ({
            id: m.id,
            name: m.name,
            provider: m.provider ?? null,
            region: m.region ?? null,
            apiModel: m.apiModel ?? m.id,
            apiProtocol: m.apiProtocol ?? null,
            tier: m.tier,
            deprecated: Boolean(m.deprecated),
            caps: m.caps,
            modalities: m.modalities,
            contextK: m.contextK,
            priceIn: m.priceIn,
            priceInCached: m.priceInCached ?? null,
            priceOut: m.priceOut,
            speedTps: m.speedTps,
            thinking: m.thinking,
            note: m.note,
          }))))
        } else if (name === 'record_feedback') {
          reply(id, textResult(recordFeedback(a)))
        } else if (name === 'get_routing_stats') {
          if (a.days !== undefined && (typeof a.days !== 'number' || !Number.isFinite(a.days) || a.days <= 0)) {
            throw new TypeError('days must be a positive number')
          }
          if (a.since !== undefined && typeof a.since !== 'string') throw new TypeError('since must be a string')
          if (a.policyVersion !== undefined && typeof a.policyVersion !== 'string') throw new TypeError('policyVersion must be a string')
          const log = readFeedbackLog(feedbackLogPath(), { days: a.days, since: a.since })
          const stats = executionSummary(log)
          const policies = a.policyVersion
            ? stats.policies.filter(item => item.version === a.policyVersion)
            : stats.policies
          reply(id, textResult({
            missing: Boolean(log.missing),
            totalRoutes: log.routes.size,
            malformed: log.malformed,
            orphaned: log.orphaned,
            shadowRoutes: stats.shadowRoutes,
            unmatchedExecutions: stats.unmatchedExecutions,
            adoptionOnly: stats.adoptionOnly,
            policies,
          }))
        } else if (name === 'explain_route') {
          if (a.prompt !== undefined && typeof a.prompt !== 'string') throw new TypeError('prompt must be a string')
          if (!a.prompt?.trim() && !a.context?.goal && !a.context?.taskType) throw new TypeError('provide a prompt or a structured goal')
          if (a.calibrate !== undefined && typeof a.calibrate !== 'boolean') throw new TypeError('calibrate must be a boolean')
          const profile = validateProfile(a.profile) ?? config.profile
          const preset = validatePreset(a.preset) ?? config.preset
          const explanation = explainRoute(a.prompt, {
            profile,
            preset,
            models: config.models,
            context: a.context,
            calibrationLogPath: a.calibrate ? feedbackLogPath() : null,
          })
          reply(id, textResult(explanation))
        } else {
          replyError(id, -32601, 'unknown tool')
        }
      } catch (e) {
        if (e instanceof TypeError) replyError(id, -32602, e.message)
        else replyError(id, -32603, 'Unable to complete the local operation')
      }
      break
    }
    default:
      if (id !== undefined) replyError(id, -32601, 'method not found')
  }
}

const rl = createInterface({ input: process.stdin, terminal: false })
rl.on('line', (line) => {
  const t = line.trim()
  if (!t) return
  try {
    handle(JSON.parse(t))
  } catch {
    // 无法解析的行直接忽略（fail-open）
  }
})
