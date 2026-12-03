---
name: model-router
description: 在开始非平凡任务前，调用 agent-model-router 分析任务画像并推荐最优模型与思考强度（Kimi K3/K2.8/K2.7/K2.6、Claude Opus/Sonnet/Haiku）。当用户要求"选模型"、"用哪个模型"、"路由"、"评估这个 prompt 该用什么跑"时使用；也用于长任务启动前的自检。
---

# Model Router —— 提示词路由技能

本技能把 `agent-model-router` 的决策能力嵌入 Agent 工作流。
引擎使用本地规则识别任务类型、复杂度、需求不明确程度和失败影响。默认排序使用启发式分数。

## 何时调用

- 用户给出的任务明显复杂（多文件改动、架构设计、长文档分析）之前
- 用户明确要求"评估该用哪个模型 / 哪个思考档"
- 批量任务开始前，决定整条流水线用哪档模型
- 简单问答、闲聊、一行命令类任务**不要调用**（路由开销大于收益）

## 如何调用（按可用工具优先级）

1. **MCP**（若已注册 `agent-model-router` server）：
   调用 `route_prompt`，传入用户提示词。宿主已明确材料与目标时可传入 `context.goal`、`inputTypes` 等结构化字段。`preset` 默认 `balanced`。
2. **CLI**（宿主启动本地 Node 进程）：把提示词作为 UTF-8 stdin。
   ```js
   import { spawnSync } from 'node:child_process'

   function routeOrNull(routerFile, prompt) {
     const result = spawnSync(process.execPath, [routerFile, 'decide', '--json'], {
       input: prompt, encoding: 'utf8', shell: false, timeout: 3000,
     })
     if (result.error || result.status !== 0) return null
     try {
       return JSON.parse(result.stdout)
     } catch {
       return null
     }
   }
   ```

## 如何应用结果

读取 JSON 中的 `recommendation`：

- `model` 是目录 ID，`modelName` 是显示名称，`apiModel` 是请求模型名。
- `effort` 有 `low`、`medium`、`high`、`max` 四档。`apiParams` 按端点协议生成，宿主按 `provider` 与 `apiProtocol` 核对模型与参数后应用建议。
- `context.requiredTools` 可声明任务实际需要的已授权工具。估算预算遇到未计量的附件时，提供包含材料的 `context.inputTokens` 和包含可计费推理的 `context.expectedOutputTokens`。

应用策略：

1. **推荐与当前一致** → 直接执行，不必向用户提及路由过程
2. **不一致** → 一句话告知用户推荐及理由，按客户端机制切换（如 `/model`），或询问用户是否切换
3. **`policy.hold: true`** → 用 `policy.holdReasons` 和 `policy.gate` 说明门控原因、实际模型档位及思考建议的变化。推荐为空时检查 `policy.constraints` 和 `filteredOut`。
4. **fail-open** → 本工具任何异常、超时、输出缺失时，忽略它继续任务，绝不因路由失败阻断工作

## 硬性规则

- 宿主按实际 Provider 的会话与缓存策略应用思考设置。Hook 通过 `additionalContext` 将建议交给宿主。
- 路由结果只是建议：用户明确指定模型/档位时，**用户优先**
- `--shadow` 记录候选建议供离线分析。`--record` 或 MCP 的 `record: true` 可获取反馈编号。判断成功率需要带判据的执行结果。策略更新前运行 `node eval/replay.mjs --check`。
