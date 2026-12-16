#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────
// agent-model-router · MCP server（零依赖，stdio，换行分隔 JSON-RPC）
// 暴露工具：
//   route_prompt      — 输入提示词，支持客户端模型白名单与会话定死锁
//   list_models       — 列出当前模型库（含完整能力、价格与协议元数据）
//   record_feedback   — 为本地路由记录追加执行结果或偏好
//   get_routing_stats — 汇总本地反馈日志的成功率、成本与延迟统计
//   explain_route     — 拆解候选模型过滤原因、评分组成与门控变化
//   detect_clients    — 只读扫描本机 15 款 AI 客户端 MCP 接入状态与声明模型（不读取密钥）
//   pin_model         — 手动将指定会话锁定到某一个客户端模型与思考档位
//   unlock_session    — 解除指定会话的模型锁定或查看当前已锁定会话
//   live_recommender_session / recommend_models_live / sync_aa_models — 仅当前会话显式开启
// ─────────────────────────────────────────────────────────────────
import { createInterface } from 'node:readline'
import {
  availablePresets,
  availableProfiles,
  filterModelsByWhitelist,
  modelsFor,
  pinModelForSession,
  readConfig,
  routeOnline,
  SessionLockStore,
  validateProfile,
} from './router.mjs'
import { CONTEXT_SCHEMA, isObject } from './lib/context.mjs'
import { feedbackLogPath, FEEDBACK_SCHEMA, readFeedbackLog, recordFeedback, recordRoute } from './lib/feedback.mjs'
import { executionSummary } from './eval/evaluate.mjs'
import { inferProfileFromClientInfo, inspectClients, SUPPORTED_CLIENT_IDS } from './lib/clients.mjs'
import { modelIdentifier, sessionKey } from './lib/session-lock.mjs'
import { createWorkspaceRadar } from './lib/workspace-radar.mjs'
import { publicLabel } from './lib/metadata.mjs'
import { LiveSessions, LIVE_SCHEMAS } from './lib/mcp-live-session.mjs'

const SERVER_INFO = { name: 'agent-model-router', version: '2.4.0' }
const PROTOCOL_VERSION = '2024-11-05'
const PROFILES = availableProfiles()
const PRESETS = availablePresets()
const EFFORTS = ['low', 'medium', 'high', 'max']

function loadServerConfig(args) {
  let configPath = null
  let cliProfile = undefined
  let cliClient = null

  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (flag === '--config') {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new TypeError('Use mcp-server.mjs [--config path] [--profile name] [--client id]')
      configPath = args[++i]
    } else if (flag === '--profile') {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new TypeError('Use mcp-server.mjs [--config path] [--profile name] [--client id]')
      cliProfile = args[++i]
    } else if (flag === '--client') {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new TypeError('Use mcp-server.mjs [--config path] [--profile name] [--client id]')
      cliClient = args[++i]
    } else {
      throw new TypeError('Use mcp-server.mjs [--config path] [--profile name] [--client id]')
    }
  }

  const base = configPath ? readConfig(configPath) : {}
  if (cliProfile !== undefined) {
    validateProfile(cliProfile, base.models)
    base.profile = publicLabel(cliProfile, 'custom')
  }
  return { config: base, cliClient }
}

let config
let detectedClientName = null
let detectedClientProfile = null
const sessionLocks = new SessionLockStore()
try {
  const loaded = loadServerConfig(process.argv.slice(2))
  config = loaded.config
  detectedClientName = loaded.cliClient
  if (loaded.cliClient) {
    const inferred = inferProfileFromClientInfo(loaded.cliClient)
    if (inferred && PROFILES.includes(inferred)) detectedClientProfile = inferred
  }
} catch (error) {
  console.error(`[model-router] ${error.message}`)
  process.exit(1)
}

const live = new LiveSessions({
  localModels: config.models ?? null,
  defaultAvailableModels: config.availableModels ?? null,
  getHostContext: () => ({
    client: detectedClientName,
    profile: config.profile ?? detectedClientProfile ?? null,
  }),
})
const radarSource = config.vnext?.prewarm === true && config.vnext.radar !== false &&
  config.vnext.cacheMs !== 0 && ['active', 'shadow'].includes(config.vnext.mode)
  ? createWorkspaceRadar({ structural: config.vnext.structural === true }) : null
const PROFILE_SCHEMA = config.models == null
  ? { type: 'string', enum: PROFILES, description: `模型库：${PROFILES.join(' / ')}（默认 ${config.profile ?? 'kimi'}）` }
  : { type: 'string', minLength: 1, description: `自定义模型库标签（默认 ${config.profile ?? 'kimi'}）` }
const PRESET_SCHEMA = { type: 'string', enum: PRESETS, default: config.preset ?? 'balanced', description: '决策偏好' }

const MODE = { type: 'string', enum: ['off', 'shadow', 'active'], description: '扩展策略只适用于新会话，已锁会话仅返回重开建议' }
const TOOLS = [
  {
    name: 'route_prompt',
    description:
      '本地路由建议，包含主/次任务画像、候选评分、可选经验贝叶斯校准与 HOLD 变化。传入 availableModels 可严格限定只在当前客户端可用模型中选出 1 个；传入 lock=true（可选 sessionId）可将选定模型定死以保护前缀缓存，硬约束失效或重复失败时查看 escalationAdvice 并新开会话。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '用户的原始提示词 / 任务描述' },
        profile: PROFILE_SCHEMA,
        preset: PRESET_SCHEMA,
        availableModels: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，当前 AI 客户端实际可用的模型 ID 白名单；提供后严格只从中路由并支持别名匹配',
        },
        sessionId: { type: 'string', description: '可选，会话 ID；配合 lock=true 或 pin_model 实现同一会话定死模型' },
        lock: { type: 'boolean', default: false, description: '为 true 时将本次选出的模型与思考档位定死到该 sessionId' },
        forceReRoute: { type: 'boolean', default: false, description: '为 true 时重算供新会话参考，原锁不变' },
        mode: MODE,
        context: CONTEXT_SCHEMA,
        record: { type: 'boolean', default: false },
        calibrate: { type: 'boolean', default: false, description: '是否启用本地反馈日志的经验贝叶斯校准' },
      },
    },
  },
  {
    name: 'list_models',
    description: '列出指定模型库或客户端白名单中的全部模型及其能力分、价格、Provider、协议与思考控制方式。',
    inputSchema: {
      type: 'object',
      properties: {
        profile: PROFILE_SCHEMA,
        availableModels: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，仅列出并解析指定客户端模型白名单',
        },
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
        profile: PROFILE_SCHEMA,
        preset: PRESET_SCHEMA,
        availableModels: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，限定解释的客户端模型白名单',
        },
        mode: MODE,
        sessionId: { type: 'string', minLength: 1 },
        context: CONTEXT_SCHEMA,
        calibrate: { type: 'boolean', default: false, description: '是否启用本地反馈日志的经验贝叶斯校准' },
      },
    },
  },
  {
    name: 'detect_clients',
    description: '只读扫描本机支持的 15 款 AI 客户端配置（含 Codex CLI、Google Antigravity、Claude Code 等），返回安装状态、MCP 接入状态、非敏感声明模型列表与推荐模型库；严格不读取或返回任何 API Key、Token 或 env 变量。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['global', 'project'], default: 'global', description: '检查范围：global（全局用户目录）或 project（当前工作目录）' },
        clients: {
          type: 'array',
          items: { type: 'string', enum: SUPPORTED_CLIENT_IDS },
          description: '可选，仅检查指定的客户端 ID 列表',
        },
        installedOnly: { type: 'boolean', default: false, description: '为 true 时仅返回已检测到安装或配置的客户端' },
      },
    },
  },
  {
    name: 'pin_model',
    description: '手动将指定会话（默认 default）定死到某个客户端模型与思考档位；后续该会话的 route_prompt 将直接沿用此锁定模型，变更请新开会话。',
    inputSchema: {
      type: 'object',
      required: ['model'],
      properties: {
        sessionId: { type: 'string', default: 'default', description: '会话 ID，默认 default' },
        model: { type: 'string', description: '要定死的模型 ID（支持客户端原始模型名）' },
        effort: { type: 'string', enum: EFFORTS, default: 'high', description: '锁定的思考档位，默认 high' },
        availableModels: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，绑定该会话允许的客户端模型白名单',
        },
      },
    },
  },
  {
    name: 'unlock_session',
    description: '解除指定会话的模型锁定；若不传 sessionId，则返回当前所有已锁定会话列表。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '要解除锁定的会话 ID（省略则仅列出当前已锁定会话）' },
      },
    },
  },
  {
    name: 'live_recommender_session',
    description: '默认关闭；仅当用户在当前会话中明确要求开启实时五维模型整合与神经推荐功能时，才可传入 action: "enable" 与 confirmUserRequest: true 开启；支持 lockModelPerSession: true（首轮定模并锁死，后续补充提示词仅动态调整该模型的思考强度）；会话结束或不再需要时可 disable 回收本地 ONNX 内存。',
    inputSchema: LIVE_SCHEMAS.live_recommender_session,
  },
  {
    name: 'recommend_models_live',
    description: '【需当前会话先通过 live_recommender_session 开启】基于五大核心维度（基础规格、智能能力、推理性能、成本经济性、安全与可靠性）融合双通道 Artificial Analysis 实时数据与本地轻量 ONNX Cross-Attention 决策模型进行 (Model × Effort) 联合推荐。默认自动收敛至当前宿主平台可用模型池并返回 platformDispatch；开启 lockModelPerSession / lockModel 后首轮定模、后续仅调整该模型思考强度。未开启会话时直接拒绝且零副作用。',
    inputSchema: LIVE_SCHEMAS.recommend_models_live,
  },
  {
    name: 'sync_aa_models',
    description: '【需当前会话先通过 live_recommender_session 开启】手动触发双通道 Artificial Analysis 实时数据同步（action: "sync"），或查看整合后的五维实时模型池（action: "list"）。未开启会话时直接拒绝且零副作用。',
    inputSchema: LIVE_SCHEMAS.sync_aa_models,
  },
]

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}
function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n')
}

function textResult(obj) {
  const result = { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] }
  if (obj?.vnext || obj?.escalationAdvice) {
    result._meta = { escalationAdvice: obj.escalationAdvice ?? null, degraded: Boolean(obj.degraded) }
  }
  return result
}

function validateAvailableModels(list) {
  if (list === undefined) return undefined
  if (!Array.isArray(list) || list.length === 0 || list.some(item => typeof item !== 'string' || !item.trim())) {
    throw new TypeError('availableModels must be a non-empty array of model IDs')
  }
  return list
}

function resolveEffectiveProfile(explicitProfile = config.profile ?? detectedClientProfile ?? undefined) {
  if (explicitProfile !== undefined) validateProfile(explicitProfile, config.models)
  return explicitProfile
}

function extensionOptions(a) {
  if (a.mode !== undefined && !MODE.enum.includes(a.mode)) throw new TypeError('Invalid mode')
  if (a.sessionId !== undefined && (typeof a.sessionId !== 'string' || !a.sessionId.trim())) throw new TypeError('Invalid session ID')
  return { mode: a.mode ?? config.vnext?.mode, vnext: config.vnext, radarSource, sessionId: a.sessionId?.trim() }
}

async function handle(msg) {
  const id = msg?.id
  const validId = typeof id === 'string' || Number.isSafeInteger(id)
  if (!isObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' ||
      (Object.hasOwn(msg, 'id') && !validId)) {
    return replyError(validId ? id : null, -32600, 'invalid request')
  }
  if (id === undefined) return
  const { method, params } = msg
  switch (method) {
    case 'initialize': {
      if (params !== undefined && !isObject(params)) return replyError(id, -32602, 'initialize params must be an object')
      if (params?.protocolVersion !== undefined && typeof params.protocolVersion !== 'string') {
        return replyError(id, -32602, 'protocolVersion must be a string')
      }
      if (isObject(params?.clientInfo) && typeof params.clientInfo.name === 'string' && params.clientInfo.name.trim()) {
        detectedClientName = params.clientInfo.name.trim()
        const inferred = inferProfileFromClientInfo(detectedClientName)
        if (inferred && PROFILES.includes(inferred)) detectedClientProfile = inferred
      }
      reply(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO })
      if (radarSource) void radarSource.refresh()
      break
    }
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
        const { arguments: a = {} } = params
        if (!isObject(a)) return replyError(id, -32602, 'tool arguments must be an object')
        if (Object.hasOwn(LIVE_SCHEMAS, name)) {
          reply(id, textResult(await live.call(name, a)))
        } else if (name === 'route_prompt') {
          if (a.prompt !== undefined && typeof a.prompt !== 'string') throw new TypeError('prompt must be a string')
          if (a.prompt === undefined && !a.context?.goal && !a.context?.taskType) throw new TypeError('provide a prompt or a structured goal')
          if (a.record !== undefined && typeof a.record !== 'boolean') throw new TypeError('record must be a boolean')
          if (a.calibrate !== undefined && typeof a.calibrate !== 'boolean') throw new TypeError('calibrate must be a boolean')
          if (a.lock !== undefined && typeof a.lock !== 'boolean') throw new TypeError('lock must be a boolean')
          if (a.forceReRoute !== undefined && typeof a.forceReRoute !== 'boolean') throw new TypeError('forceReRoute must be a boolean')
          if (a.sessionId !== undefined && (typeof a.sessionId !== 'string' || !a.sessionId.trim())) {
            throw new TypeError('sessionId must be a non-empty string')
          }
          const profile = resolveEffectiveProfile(a.profile)
          const { preset = config.preset } = a
          const availableModels = validateAvailableModels(a.availableModels) ?? config.availableModels ?? null
          const report = await routeOnline(a.prompt, {
            profile,
            preset,
            models: config.models,
            availableModels,
            ...extensionOptions(a),
            lock: Boolean(a.lock),
            forceReRoute: Boolean(a.forceReRoute),
            context: a.context,
            calibrationLogPath: a.calibrate ? feedbackLogPath() : null,
          }, sessionLocks)
          reply(id, textResult(a.record ? recordRoute(report, { entrypoint: 'mcp' }) : report))
        } else if (name === 'list_models') {
          const profile = resolveEffectiveProfile(a.profile)
          const availableModels = validateAvailableModels(a.availableModels) ?? config.availableModels ?? null
          const models = availableModels
            ? filterModelsByWhitelist(config.models ?? modelsFor('all'), availableModels).models
            : (config.models ?? modelsFor(profile))
          reply(id, textResult(models.map(m => ({
            id: m.id,
            clientModelId: m.clientModelId ?? m.apiModel ?? m.id,
            catalogMatch: m.catalogMatch ?? 'exact',
            name: m.name,
            provider: m.provider ?? null,
            region: m.region ?? null,
            apiModel: m.apiModel ?? m.id,
            apiProtocol: m.apiProtocol ?? null,
            tier: m.tier,
            deprecated: Boolean(m.deprecated),
            caps: m.caps,
            modalities: m.modalities,
            tools: m.tools ?? [],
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
          if (a.prompt === undefined && !a.context?.goal && !a.context?.taskType) throw new TypeError('provide a prompt or a structured goal')
          if (a.calibrate !== undefined && typeof a.calibrate !== 'boolean') throw new TypeError('calibrate must be a boolean')
          const profile = resolveEffectiveProfile(a.profile)
          const { preset = config.preset } = a
          const availableModels = validateAvailableModels(a.availableModels) ?? config.availableModels ?? null
          const explanation = await routeOnline(a.prompt, {
            ...extensionOptions(a),
            profile,
            preset,
            models: config.models,
            availableModels,
            context: a.context,
            calibrationLogPath: a.calibrate ? feedbackLogPath() : null,
          }, sessionLocks, { explain: true })
          reply(id, textResult(explanation))
        } else if (name === 'detect_clients') {
          const scope = a.scope ?? 'global'
          if (scope !== 'global' && scope !== 'project') throw new TypeError('scope must be global or project')
          if (a.installedOnly !== undefined && typeof a.installedOnly !== 'boolean') throw new TypeError('installedOnly must be a boolean')
          let clientsFilter
          if (a.clients !== undefined) {
            if (!Array.isArray(a.clients) || a.clients.some(c => typeof c !== 'string' || !SUPPORTED_CLIENT_IDS.includes(c))) {
              throw new TypeError(`clients must be a subset of: ${SUPPORTED_CLIENT_IDS.join(', ')}`)
            }
            clientsFilter = a.clients
          }
          const inspected = inspectClients({ scope, clients: clientsFilter }).map(entry => ({
            ...entry, configPath: null,
            configuredProfile: PROFILES.includes(entry.configuredProfile) ? entry.configuredProfile : null,
            declaredModels: entry.declaredModels.filter(modelIdentifier),
          }))
          const clients = a.installedOnly ? inspected.filter(c => c.installed) : inspected
          reply(id, textResult({
            currentClient: detectedClientProfile ? publicLabel(detectedClientName) : null,
            inferredClientProfile: detectedClientProfile,
            configuredProfile: config.profile ?? null,
            scope,
            totalSupported: inspected.length,
            installedCount: inspected.filter(c => c.installed).length,
            registeredCount: inspected.filter(c => c.registered).length,
            clients,
          }))
        } else if (name === 'pin_model') {
          const availableModels = validateAvailableModels(a.availableModels) ?? config.availableModels ?? null
          const pinned = pinModelForSession(sessionLocks, {
            sessionId: a.sessionId ?? 'default',
            model: a.model,
            effort: a.effort ?? 'high',
            availableModels,
            models: config.models,
          })
          reply(id, textResult({ pinned: true, lock: pinned }))
        } else if (name === 'unlock_session') {
          if (a.sessionId === undefined) {
            reply(id, textResult({ activeLocks: sessionLocks.list() }))
          } else {
            if (typeof a.sessionId !== 'string' || !a.sessionId.trim()) throw new TypeError('sessionId must be a non-empty string')
            const removed = sessionLocks.unlock(a.sessionId.trim())
            reply(id, textResult({ sessionId: sessionKey(a.sessionId.trim()), unlocked: removed, activeLocks: sessionLocks.list() }))
          }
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
      replyError(id, -32601, 'method not found')
  }
}

const rl = createInterface({ input: process.stdin, terminal: false })
process.once('exit', () => live.kill())
process.once('SIGINT', () => process.exit(130))
process.once('SIGTERM', () => process.exit(143))
try {
  for await (const line of rl) {
    const t = line.trim()
    if (!t) continue
    let message
    try {
      message = JSON.parse(t)
    } catch {
      replyError(null, -32700, 'parse error')
      continue
    }
    await handle(message)
  }
} finally {
  await live.close()
}
