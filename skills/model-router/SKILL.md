---
name: model-router
description: 在开始非平凡任务前，调用 agent-model-router 分析任务画像并推荐最优模型与思考强度（覆盖中美 10 大厂商 32 个 Agent 模型，支持 Codex / Google Antigravity 等 15 款客户端原生 MCP 接入、客户端模型白名单与会话定死锁）。当用户要求"选模型"、"用哪个模型"、"路由"、"定死模型"或"检查哪些 AI 客户端接入了 MCP"时使用。
---

# Model Router —— 提示词路由技能

本技能把 `agent-model-router` 的决策能力嵌入 Agent 工作流。
引擎使用本地规则识别任务类型、复杂度、需求不明确程度和失败影响。默认排序使用启发式分数。

## 何时调用

- 用户给出的任务明显复杂（多文件改动、架构设计、长文档分析）之前
- 用户明确要求"评估该用哪个模型 / 哪个思考档"或"只在当前客户端的模型里选一个定死"
- 批量任务开始前，决定整条流水线用哪档模型
- 需要检查本机各 AI 客户端的 MCP 接入状态（调用 `detect_clients`，只读且不读取密钥）
- 简单问答、闲聊、一行命令类任务**不要调用**（路由开销大于收益）

## 如何调用（按可用工具优先级）

1. **MCP**（若已注册 `agent-model-router` server）：
   调用 `route_prompt`，传入用户提示词。宿主已明确材料与目标时可传入 `context.goal`、`inputTypes` 等结构化字段。`preset` 默认 `balanced`。
   - `route_prompt`：传入用户提示词；若当前客户端有明确可用模型列表，传入 `availableModels: [...]` 严格限定候选池；传入 `lock: true`（可选 `sessionId`）将选出的模型与思考档位定死到当前会话，保护前缀缓存。
   - `pin_model` / `unlock_session`：手动将当前会话定死到指定模型，或在需要切换时解锁。
   - `explain_route`：需要向用户解释候选评分拆解、过滤原因与门控变化时调用。
   - `get_routing_stats`：查看本地反馈日志的成功率、成本与延迟统计。
   - `detect_clients`：只读查看本机 15 款主流 AI 客户端（含 Codex CLI、Google Antigravity）的 MCP 接入状态与声明模型。
2. **CLI**（宿主启动本地 Node 进程）：把提示词作为 UTF-8 stdin。
   ```js
   import { execFile } from 'node:child_process'

   function routeOrNull(routerFile, prompt) {
     return new Promise(resolve => {
       const child = execFile(process.execPath, [routerFile, 'decide', '--json'], {
         encoding: 'utf8', shell: false, windowsHide: true, timeout: 3000, killSignal: 'SIGKILL',
       }, (error, stdout) => {
         if (error) return resolve(null)
         try { resolve(JSON.parse(stdout)) } catch { resolve(null) }
       })
       child.stdin?.on('error', () => resolve(null))
       child.stdin?.end(prompt, 'utf8')
     })
     .catch(() => null)
   }
   ```

## 实时五维推荐（MCP，默认关闭）

仅当用户在**当前会话明确要求开启**实时五维模型整合与神经推荐时，才可调用 `live_recommender_session` 并传入 `action: "enable", confirmUserRequest: true`。普通选模请求、复杂任务或历史授权均不能触发开启。每个会话使用独立的 `sessionId`，后续调用沿用原值。用 `status` 查询状态，会话结束或不再需要时用 `disable` 关闭，最后一个会话关闭时回收本地 ONNX 内存。

- 开启后用 `recommend_models_live` 传入 `prompt`（默认 `scope: "platform"` 自动收敛至当前宿主平台的可用模型池；传入 `availableModels` 可进一步限定为精确白名单）。建议开启 `lockModelPerSession: true`（或调用时传 `lockModel: true`）：首轮选定模型并锁死，同一会话后续补充提示词**不再切换模型**，仅动态调整该模型的思考强度（保护前缀缓存）。返回中的 `platformDispatch` 给出当前平台原生派发信息（Codex 对应 `wireModel + reasoningEffort`，Antigravity 对应 `subagentModel`）。默认按需启动本地 ONNX，`useNeural: false` 仅做确定性评分。
- 对支持自定义 `base_url` 的客户端（如 Codex 自定义 provider、Claude Code、OpenCode 等），可运行 `node router.mjs auto-proxy --upstream <url> --client codex --allowed-models <...>` 实现类 Grok Auto 透明自动路由代理（同样严格遵循“首轮定模，同会话后续仅调思考强度”）。
- `sync_aa_models` 的 `list` 查看模型池，`sync` 手动同步 Artificial Analysis。开启本身不会同步。离线使用可在开启时指定 `aaChannel: "offline"`。凭据仅由宿主环境提供，禁止通过工具传递。

## 如何应用结果

读取 JSON 中的 `recommendation`：

- `model` 是目录 ID，`modelName` 是显示名称，`apiModel` 是请求模型名。
- `effort` 有 `low`、`medium`、`high`、`max` 四档。`apiParams` 按端点协议生成，宿主按 `provider` 与 `apiProtocol` 核对模型与参数后应用建议。
- `context.requiredTools` 可声明任务实际需要的已授权工具。估算预算遇到未计量的附件时，提供包含材料的 `context.inputTokens` 和包含可计费推理的 `context.expectedOutputTokens`。
- 使用白名单时，`clientModelId` 对应客户端请求中的模型名。会话锁状态及约束冲突原因见 `lock`。`mode: "shadow"` 只计算新会话对照，`mode: "active"` 允许新会话采用风险与健康信号。

应用策略：

1. **推荐与当前一致** → 直接执行，不必向用户提及路由过程
2. **不一致** → 只在新会话初始化时采用建议。活跃会话沿用原锁，遇到 `escalationAdvice` 时告知用户重开会话的理由和备选模型
3. **`policy.hold: true`** → 用 `policy.holdReasons` 和 `policy.gate` 说明门控原因、实际模型档位及思考建议的变化。推荐为空时检查 `policy.constraints` 和 `filteredOut`。
4. **fail-open** → 本工具任何异常、超时、输出缺失时，忽略它继续任务，绝不因路由失败阻断工作

## 硬性规则

- 宿主按实际 Provider 的会话与缓存策略应用思考设置。Hook 通过 `additionalContext` 将建议交给宿主。
- 启用会话锁后始终沿用已选模型和思考档位。硬约束失效时停止使用不适用的候选，保留原锁。`forceReRoute` 只读重算，重开会话时使用新的会话 ID。
- 路由结果只是建议：用户明确指定模型/档位时，**用户优先**
- `--shadow` 记录候选建议供离线分析。`--record` 或 MCP 的 `record: true` 可获取反馈编号。策略更新前运行 `node eval/replay.mjs --check`。
