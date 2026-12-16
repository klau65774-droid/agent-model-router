<div align="center">

# agent-model-router

**首轮前选一次，整个会话沿用同一模型和思考档位。**

[![Version](https://img.shields.io/badge/version-2.4.0-24292f?style=flat-square)](package.json)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-339933?style=flat-square)](package.json)
[![MIT](https://img.shields.io/badge/license-MIT-24292f?style=flat-square)](LICENSE)
[![Dependencies](https://img.shields.io/badge/dependencies-0-24292f?style=flat-square)](package.json)
[![Router checks](https://github.com/klau65774-droid/agent-model-router/actions/workflows/router-checks.yml/badge.svg)](https://github.com/klau65774-droid/agent-model-router/actions/workflows/router-checks.yml)
[![MCP](https://img.shields.io/badge/MCP-stdio-6554c0?style=flat-square)](mcp-server.mjs)

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

[数据](#数据表现) · [示例](#路由前后) · [安装](#安装与接入) · [CLI](#cli-命令与参数) · [MCP](#mcp-工具) · [卸载](#卸载)

**agent-model-router v2.4.0** · [`rules-v3.4.0`](router.mjs) · [15 款客户端](lib/clients.mjs) · [11 个 MCP 工具](mcp-server.mjs) · [Auto-Proxy](lib/auto-proxy.mjs)

> **主分类命中 98/98** · **硬约束违规 0/98** · 仿真会话延迟 **−4.312%** · 仿真费用 **+4.017%**
>
> **同时**，关键样例中选低模型档位或思考强度的为 **0/22**（只计合规推荐）。[会话锁测试](test/session-lock.test.mjs)验证了强制重算也保留原锁。线上中途换模率和缓存失效率尚无实测。<!-- TODO: fill verified metric -->

[98 条合成样例](eval/cases.jsonl)，分属 47 个语义组。分类对比 `4d9cffe` 的[冻结预测](eval/baseline.json)与当前规则。耗时和费用对比当前 `off` 与 `active` 的 82 对可比结果。[评测报告](docs/evaluation.md)

改一个错字，也可能用掉最贵模型的一轮调用。<br>
修到一半换模型，下一轮可能复用不了前缀缓存，推理也容易断档。<br>
`agent-model-router` 读取本地模型声明。宿主交给它可用模型 ID、任务描述和可选的工作区信号。<br>
首轮请求前完成路由并锁定结果。后续复用同一个会话 ID。

## 数据表现

### 冻结策略与当前规则

[回放程序](eval/evaluate.mjs)按旧版 Kimi 和 Claude 目录快照给旧策略评分。两代策略共用[工具测试目录](eval/fixtures.mjs)。同一语义组只进入一个集合。

| 集合 | 策略 | 分类命中 | 硬约束违规 | 可行却漏荐 | 选高 | 选低 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| tuning | `4d9cffe` | 35/63 | 7/63 | 0/63 | 15/53 | 8/53 |
| tuning | `rules-v3.3.0` | 63/63 | 0/63 | 0/63 | 3/57 | 0/57 |
| holdout | `4d9cffe` | 10/35 | 4/35 | 0/35 | 14/30 | 5/30 |
| holdout | `rules-v3.3.0` | 35/35 | 0/35 | 0/35 | 0/31 | 0/31 |
| 合计 | `4d9cffe` | 45/98 | 11/98 | 0/98 | 29/83 | 13/83 |
| 合计 | `rules-v3.3.0` | **98/98** | **0/98** | **0/98** | **3/88** | **0/88** |

分类正确，模型也可能选错。最后两列只统计非空且合规的推荐。模型档位或思考强度任一越界就计入对应方向。32 条标记为 `critical` 的样例中，22 条得到合规推荐，10 条无可行模型。3 条选高的样例全在调参集，分别为 `release-notes-3`、`no-work-schedule-1` 和 `no-work-schedule-2`。

| 主任务 | 样例数 | 调参集，旧 → 新 | 保留集，旧 → 新 |
| --- | ---: | ---: | ---: |
| `agentic` | 8 | 4/6 → 6/6 | 2/2 → 2/2 |
| `analysis` | 12 | 5/8 → 8/8 | 0/4 → 4/4 |
| `chat` | 4 | 2/2 → 2/2 | 1/2 → 2/2 |
| `code` | 10 | 4/7 → 7/7 | 3/3 → 3/3 |
| `extract` | 16 | 4/10 → 10/10 | 0/6 → 6/6 |
| `knowledge` | 12 | 2/6 → 6/6 | 3/6 → 6/6 |
| `multimodal` | 10 | 5/6 → 6/6 | 1/4 → 4/4 |
| `reasoning` | 8 | 3/6 → 6/6 | 0/2 → 2/2 |
| `translate` | 10 | 5/8 → 8/8 | 0/2 → 2/2 |
| `writing` | 8 | 1/4 → 4/4 | 0/4 → 4/4 |

### 相同负载下的新会话仿真

[实验脚本](eval/experiment.mjs)为 `code` 和 `agentic` 注入跨层变更，其他任务注入文档变更。从首条起每隔 11 条给首选端点模拟两次限流。两组共用负载和参考前沿。只有双方都有推荐且仿真参数齐全的样例才计入均值。

| 集合 | 模式 | 平均毫秒 | 平均美元 | 前沿命中 | 健康检查替换 |
| --- | --- | ---: | ---: | ---: | ---: |
| tuning | `off` | 114534.788 | 0.20441578 | 53/53 | 0 |
| tuning | `active` | 109044.355 | 0.21252049 | 53/53 | 5 |
| holdout | `off` | 71718.742 | 0.05670893 | 29/29 | 0 |
| holdout | `active` | 69634.150 | 0.05918058 | 29/29 | 3 |
| 合计 | `off` | 99392.528 | 0.15217799 | 82/82 | 0 |
| 合计 | `active` | 95106.600 | 0.15829052 | 82/82 | 8 |

`active` 改变了 9/98 个首轮选择（9.18%）。安全退化为 0。实验把硬约束和中高失败影响也计入关键范围，共 41 条。`off` 与 `shadow` 的预测一致 98/98。两组主分类的 Brier 均为 0.033156，十箱 ECE 均为 0.144796。

### 表格里没写出的两件事

1. **空推荐也能是正确答案。** [审计回归](test/audit-regressions.test.mjs)验证了预估费用为 0.089 美元时，预算等额可过，降到 0.088999 就拒绝。有预算却没计入附件用量时返回 `incomplete`。[混沌测试](test/chaos-and-evolution.test.mjs)覆盖读到旧锁的写入方、损坏的锁文件和供应商变更。
2. **规则和样例标签出自同一实现者。** [评测报告](docs/evaluation.md)里与推荐一致的真实执行为零。线上成功率、账单费用和推理耗时 P50/P95 尚无实测。<!-- TODO: fill verified metric -->

**首轮前按任务选模型。会话开始后就守住这个选择。** 省钱或提速都是可能的副作用。这次仿真花了更多钱，换来更短的等待。

```bash
node eval/replay.mjs --check --compare-vnext
```

## 路由前后

从[样例集](eval/cases.jsonl)取两条原始指令，用指定的客户端模型池重跑。对照只允许旗舰，第二次加入轻量模型。这里用目录 ID 单独演示 CLI，与冻结评测分开。请使用新的会话 ID。示例会用 `task.json` 保存不同输入，注意保留自己的文件。下面两段输出均截取自 [`decide`](router.mjs) 的 `policy.gate.after`。

### 提取两个字段 · `equipment-table-2`

```bash
node router.mjs decide "Pull the asset ID and quantity from the source rows and emit CSV." --allowed-models gpt-6.2-astra --mode off --json
node router.mjs decide "Pull the asset ID and quantity from the source rows and emit CSV." --allowed-models gpt-6-luna,gpt-6.2-astra --mode off --session equipment-table-2 --lock --json
```

```json
{"model":"gpt-6-luna","tier":"lite","effort":"low","apiParams":{"reasoning":{"effort":"low"}}}
```

**路由前**只有 `gpt-6.2-astra / low`。**路由后**识别为 `extract`，复杂度 14，失败影响低，未触发 HOLD。旗舰在低思考档扣 8 分。Luna 以 75.2 分胜过 52.3 分，`lock.status` 为 `pinned`。

### 迁移生产数据库 · `production-migration-2`

把[实验脚本](eval/experiment.mjs)中的工程变更信号存为 `task.json`。这样换台机器也能复现相同的工作区输入。

```json
{
  "workspaceRadar": {
    "dominantDomain": "api_backend", "confidence": 0.9,
    "blastRadiusScore": 0.85, "crossLayerCoupling": true,
    "churnHotspotScore": 0.5, "structuralRiskScore": 0.4
  }
}
```

```bash
node router.mjs decide "Migrate the production database with zero downtime and a rollback plan." --allowed-models gpt-6.2-astra --mode off --json
node router.mjs decide "Migrate the production database with zero downtime and a rollback plan." --allowed-models gpt-6-luna,gpt-6.2-astra --context task.json --mode active --session production-migration-2 --lock --json
```

```json
{"model":"gpt-6.2-astra","tier":"flagship","effort":"max","apiParams":{"reasoning":{"effort":"max"}}}
```

**两次都选中** `gpt-6.2-astra / max`。`code` 起分 42，系统约束加 25，工作区风险再加 7。生产变更本身就足以触发 `max`。HOLD 优先选 `flagship`，`vnext.safetyFloor` 守住该档位。旗舰本来就排第一，所以 `tierRaised` 为 `false`。

```bash
node router.mjs decide "Translate this heading." --session production-migration-2 --force-reroute --json
```

此时 `lock.status` 为 `locked`，当前会话仍用 Astra。`escalationAdvice.recommendedNextModel` 只为新会话建议 Luna。

## 本地客户端与模型目录

静态目录会过期，配置里也可能留着账号已无权调用的模型。[客户端发现](lib/clients.mjs)检查配置文件或已知目录，提取声明的模型 ID。先从第一条线索推断模型库，识别不了就用客户端默认值。程序不会查询订阅。用 `--allowed-models` 或 `availableModels` 传入宿主确认可用的 ID，才能限定候选范围。

- **JSON / JSONC** 读取 `model`、`defaultModel`、`availableModels`、`models`（字符串、对象 ID 或映射键）和 `provider.*.models` 的键。
- **TOML** 读取顶层及 `[profiles.*]` 内用双引号包裹的 `model` 值。找到 Codex 全局配置后，还会读取同目录的 `*.config.toml`。

项目路径相对 `<repo-root>`。横杠代表只支持全局注册。`<app>` 和 `<xdg>` 的含义见配置表。`<storage>` 代表 `<app>/Code/User/globalStorage`。除特殊标注外，`mcpServers` 使用 `command` 和 `args`。

| 客户端 · ID | 发现格式 · 默认库 | 全局配置 | 项目配置 | MCP 入口 |
| --- | --- | --- | --- | --- |
| Claude Code · `claude-code` | JSON · `claude` | `~/.claude.json` | `.mcp.json` | `mcpServers` |
| Codex CLI · `codex` | TOML · `openai` | `~/.codex/config.toml` | `.codex/config.toml` | `mcp_servers` |
| Google Antigravity · `antigravity` | JSON · `all` | `~/.gemini/config/mcp_config.json` | `.agents/mcp_config.json` | `mcpServers` |
| Kimi Code · `kimi-code` | JSON · `kimi` | `~/.kimi-code/mcp.json` | `.kimi-code/mcp.json` | `mcpServers` + `transport: stdio` |
| Gemini CLI · `gemini-cli` | JSON · `gemini` | `~/.gemini/settings.json` | `.gemini/settings.json` | `mcpServers` |
| Qwen Code · `qwen-code` | JSON · `qwen` | `~/.qwen/settings.json` | `.qwen/settings.json` | `mcpServers` |
| OpenCode · `opencode` | JSONC · `all` | `<xdg>/opencode/opencode.json` | `opencode.json` | `mcp` + `type: local` |
| Cursor · `cursor` | JSON · `all` | `~/.cursor/mcp.json` | `.cursor/mcp.json` | `mcpServers` |
| Windsurf · `windsurf` | JSON · `all` | `~/.codeium/windsurf/mcp_config.json` | — | `mcpServers` |
| VS Code / Copilot · `vscode` | JSONC · `all` | `<app>/Code/User/mcp.json` | `.vscode/mcp.json` | `servers` + `type: stdio` |
| Trae · `trae` | JSON · `cn` | `<app>/Trae/User/mcp.json` | `.trae/mcp.json` | `mcpServers` |
| Cline · `cline` | JSON · `all` | `<storage>/saoudrizwan.claude-dev/settings/cline_mcp_settings.json` | — | `mcpServers` |
| Roo Code · `roo-code` | JSON · `all` | `<storage>/rooveterinaryinc.roo-cline/settings/mcp_settings.json` | — | `mcpServers` |
| Zed · `zed` | JSONC · `all` | `<xdg>/zed/settings.json` | `.zed/settings.json` | `context_servers` + `command.path` |
| Claude Desktop · `claude-desktop` | JSON · `claude` | `<app>/Claude/claude_desktop_config.json` | — | `mcpServers` |

[目录](models/catalog.json)采用版本 3 的结构，快照日期为 2026-11-28。超过 180 天，`policy` 会提示更新。`all` 共 32 条，含已退役的 `grok-4.1-fast`。`cn` 包括 `kimi`、`deepseek`、`qwen`、`glm`、`minimax` 和 `doubao`。`us` 包括 `claude`、`openai`、`gemini` 和 `xai`。

每条记录把 `id` 映射到 `provider`、`apiModel`、`apiProtocol` 和 `thinking`。排序读取 `tier`、五项 `caps` 能力分、`modalities`、`contextK`、`priceIn`、`priceInCached`、`priceOut` 和 `speedTps`。内置条目没有声明 `tools`。需要工具时可传入能力已核实的自定义 `models` 数组，替换整个目录。[元数据检查](lib/metadata.mjs)限制 ID 和标签，丢弃自定义自由备注。

[白名单匹配](lib/session-lock.mjs)在完整目录或替换目录里查找。先精确匹配 ID，再归一化供应商前缀、日期或 `latest` 后缀和分隔符。未知 ID 会按名称推断能力、工具和价格，标记 `catalogMatch: "fallback"`，报告同时标记降级。用 `node router.mjs models --profile all` 查看目录快照。推断出的条目需要向供应商核实。`clientModelId` 保留宿主写法，`apiModel` 对应端点模型名。

`apiParams` 按端点协议生成。OpenAI Responses 使用 `reasoning.effort`，Anthropic 使用自适应思考和 `output_config.effort`，Gemini 在 `generation_config.thinking_level` 中把 `max` 映射为 `high`。Kimi Chat 把 `medium` 映射为 `high`。开关式协议可在 `low` 关闭思考。`always` 思考模式和 `default` 协议返回 `{}`。

## 任务画像与工作区探测

[分类器](lib/task-profile.mjs)先判断要交付什么。它跳过围栏代码、引用示例、带标记的原文和被否定的动作。`context.goal` 把指令与材料分开。显式 `taskType` 优先。靠规则推断时，最多两个分数接近的次要任务共享 25% 能力权重，主任务占 75%。五项能力分别是推理、编程、中文、写作和工具编排。

复杂度、歧义、失败影响和输入长度分别计算。证明、分布式变更、操作步骤和显式约束会提高复杂度。初始思考档位在 25、40、70 分处切换（`low` → `medium` → `high` → `max`）。翻译、提取和闲聊初始最高为 `medium`。高失败影响直接使用 `max`。这三类任务目标明确且影响中等时，HOLD 只提思考档。其他触发情形还会优先考虑 `pro` 或 `flagship`。`policy.holdReasons` 给出触发原因。比较 `policy.gate.before` 和 `policy.gate.after` 可看出实际变化。

### 给路由设置预算

本例把以下[结构化上下文](lib/context.mjs)存为 `task.json`。`inputTypes` 覆盖自动推断，可选 `text`、`code`、`document`、`table`、`json`、`image`、`audio` 和 `video`。模型必须声明 `requiredTools` 中的每个工具。

```json
{
  "goal": "Translate the header into Chinese.",
  "taskType": "translate", "inputTypes": ["document"], "requiredTools": [],
  "inputTokens": 100000, "expectedOutputTokens": 10000, "cacheHitRate": 0,
  "failureImpact": "low", "budget": {"maxEstimatedUsd": 0.14}
}
```

```bash
node router.mjs explain "Translate the header into Chinese." --profile kimi --context task.json
```

窗口（`contextK × 1000`）要容纳输入与输出之和。没给输出估计时，总窗口按 `ceil(1.6 × input)` 预留。行内文本按中日韩字符、其他字符和词数估算。有预算时必须填含计费推理在内的预计输出，未计量的文档或媒体还要填总输入量。缺少计数会返回 `incomplete` 和 `missingFields`。信息齐全但无合规候选则返回 `no_eligible_models`。

### 这次改动涉及哪里？

[工作区探测](lib/workspace-radar.mjs)读取 Git 状态、相对 HEAD 的增删行数和最近最多 20 次提交。它统计最多 500 个文件的后缀占比、改动热点和六类分布（`ui`、`api_backend`、`systems_native`、`data_schema`、`infra_ci`、`docs`）。涉及三层或命中迁移等敏感路径，就可能标记跨层耦合。可选的 `structural` 采样最多查看 8 个小于 64 KiB 的变更文件，检查嵌套深度和并发标记。

对 `code`、`agentic` 和 `analysis`，主动策略最多加 12 分复杂度。先按影响范围 55%、改动频度 25%、结构风险 20% 加权，再乘置信度。工程变更还可能提高编程权重。在线扫描预算最高 45 毫秒。Git 太慢时退回到有限的索引元数据或浅层目录扫描。普通目录条目不算改动。注意查看 `degraded`。

## 费用、延迟与校准

**单次请求。** [硬预算检查](router.mjs)按每百万 token 的美元价格计算。用 `context.cacheHitRate`（0–1）混合普通输入价和缓存价。没缓存价就按原价算。输入量乘混合价，加上计费输出量乘 `priceOut`，再除以一百万。刚好等于上限可以通过。缺少报价则无法通过预算检查。

**整个会话。** [仿真器](lib/physics-sim.mjs)结合复杂度与工作区风险推算 3–10 轮。长输入按段采样，回答和追问逐轮累积到上下文，新追问不计入缓存复用。`vnext.promptCacheHitRatio` 可覆盖仿真假设。风险越高，预期复用越少。

```text
TTFT (ms) = baseTtftMs + 1000 × effectivePrefillTokens / prefillTps
tokens/s  = decodeTps / (1 + kvDecayAlpha × max(0, ctxLen / contextSweetSpot − 0.5))
turn (ms) = TTFT + 1000 × estOutputPerTurn / (tokens/s)
```

`vnext.candidates` 给出逐轮费用、峰值上下文、溢出比例和支配关系。帕累托前沿同时比较质量、时间和费用。`vnext.roles` 给出 `balancedOptimal`、`highestCeiling`、`fastestViable` 和 `cheapestViable`。后两者要求质量至少达到最高分的 80%，且预计不会溢出。首个 token 延迟（TTFT）、总耗时、费用、溢出和被同档模型支配都会带来软扣分。缺少仿真参数时不扣分，也不进入前沿。

**实际执行。** [校准模块](lib/calibration.mjs)根据成功、失败和实测重试次数调分，不拟合速度或价格曲线。`--calibrate` 只取当前策略、执行模型与推荐一致的非影子记录，按任务和模型分组。累计 20 条已知结果后，将质量分换算成强度为 5 的先验，再结合成功次数计算 Beta-Binomial 后验及近似 95% 区间。调整幅度限制在 −12 到 +10 分。样本不足沿用启发式分数。`temperature` 只调整分类置信度。

## 会话锁、会话守卫与锁代理

### 固定一次决策

[`SessionLockStore`](lib/session-lock.mjs)取会话 ID 的 SHA-256 摘要前 32 个十六进制字符作键。CLI 和 Hook 可共用文件。每次写入先取得独占锁，重读已有记录，再重命名发布。MCP 把锁放在当前服务进程内。每轮都传原始 `sessionId`。`lock: true` 省略 ID 会使用 `default`。不同对话应分配不同 ID。

- `pinned` 记录模型、客户端 ID、思考强度、档位、白名单和端点摘要。`locked` 沿用选择，返回 `scoreKind: "locked"` 和空排行。持久化失败时可能返回 `unavailable` 和 `locked: false`。
- 白名单、供应商、API 模型、协议发生冲突，或硬约束不再满足时，返回 `constraint_conflict`。原锁保留，`recommendation` 变为 `null`。检查 `filteredOut`。若 `escalationAdvice.shouldStartFreshSession` 为真，请新开会话再应用建议。`--force-reroute` / `forceReRoute` 只为新会话计算建议。
- 需要换模型时，用新 ID 开会话。MCP 的 `pin_model` 拒绝重复锁定。用原始 ID 调用 `unlock_session` 可解锁，之后再手动指定模型。省略 ID 只列出锁。CLI 没有会话解锁子命令。嵌入式宿主可调用 `store.unlock(sessionId)`。

### 识别端点异常和反复失败

[守卫](lib/session-guard.mjs)在主日志和最近两个分片里合计最多读取 256 KiB，按模型和供应商观察最近 15 分钟。120 秒内两次符合条件的失败，或一次 `quota_exhausted`，就会熔断。退避从 30 秒开始，逐次翻倍，最高 300 秒。半开探测观察到成功才会关闭熔断。新会话在主动模式下可选同档健康候选，优先换供应商。

守卫比较近期请求的字符三元组摘要、重试词、指令缩短程度和执行失败记录。`thrashingScore ≥ 0.7` 时建议新开会话。`recommendedNextModel` 可能为 `null`。已锁定时还可查看返回的 `vnext.lockHealth` 和 `vnext.advisoryOnly`（如有）。[路由器](router.mjs)约束自己的返回结果，无法观察客户端绕过路由器的换模行为。

### 在提示词之外固定模型

**仅 Codex** 支持[配置锁](lib/clients.mjs)，写入顶层 `model` 和 `model_reasoning_effort`。先预览，移除 `--dry-run` 才会写入。单独执行 `unlock-client codex` 只移除思考强度。`--restore-backup` 会用最近的 `.bak` 替换整个文件，恢复前先核对备份。

```bash
node router.mjs lock-client codex --model gpt-6.2-astra --effort high --dry-run --json
node router.mjs unlock-client codex --restore-backup --dry-run --json
```

客户端支持自定义基址，且需要在出站请求中固定模型时，可用[本地回环代理](lib/lock-proxy.mjs)。宿主已执行锁定就可以跳过。请选用实际有权调用的上游和模型。

```bash
node router.mjs lock-proxy --upstream https://api.openai.com --model gpt-6.2-astra --effort high --protocol auto --port 8787
```

客户端基址设为 `http://127.0.0.1:8787/v1`。代理仅改写含 `model` 的 JSON POST 对象。Responses 写入 `reasoning.effort`，Chat 写入 `reasoning_effort`，Anthropic 设置自适应思考和 `output_config.effort`。消息与工具字段值保留，其他载荷透传，响应支持 SSE 流式转发。用 `GET /__amr/status` 查看计数，`upstreamHost` 始终为 `null`。

## 反馈、回放与规则演进

### 记录实际执行

```bash
node router.mjs decide "Extract the customer IDs." --profile claude --record --json
```

若 `recording.status` 为 `failed`，仍可能有推荐，但没有可关联的 ID。记录成功后，把返回的 `routeId` 填入 `feedback-request.json`。实际模型使用目录 ID。下例表示测试失败，只在符合真实情况时提交。[反馈格式](lib/feedback.mjs)没有“选高”或“选低”字段。可以写 `adopted: false` 和实际改用的模型。要记录失败后升级，先提交本次失败，再为新会话的重试生成新的路由 ID。

```json
{
  "routeId": "cd72ac87-c293-4c77-9d4e-3c56af02c9d8",
  "actualModel": "claude-haiku-5-5",
  "adopted": true,
  "outcome": {
    "status": "failure",
    "criterion": {"source": "test", "description": "Expected IDs did not match"}
  },
  "metrics": {"costUsd": {"kind": "missing", "value": null}}
}
```

```bash
node router.mjs feedback feedback-request.json
node router.mjs stats --days 30
node router.mjs decide "Extract the customer IDs." --profile claude --calibrate --json
node eval/replay.mjs --check --feedback ~/.agent-model-router/feedback.jsonl
```

Windows PowerShell 下可用 `"$HOME/.agent-model-router/feedback.jsonl"` 作为 `--feedback` 路径。记录和反馈须使用同一日志。

- `routeId` 加 `adopted` 即可单独记录偏好。执行记录必须带 `actualModel`。`success` 与 `failure` 必须给判据，来源可为 `test`、`validator`、`human_review` 或 `user_confirmation`。`unknown` 不进入成功率分母。失败可带 `errorCode`（`429`、`rate_limit`、`timeout`、`quota_exhausted`）。
- 将 `retries`、`inputTokens`、`outputTokens`、`latencyMs` 和 `costUsd` 标为 `measured`、`estimated` 或 `missing`（值为 null）。重试按整次执行汇总。费用与延迟只统计实测值。[反馈示例](docs/feedback.md)展示了输入格式。当前实现落盘前把判据文本替换为 `[redacted]`。
- [回放](eval/replay.mjs)重新运行带标签的样例。程序按 ID 和策略关联本地反馈，分别保留最新执行与最新偏好。影子路由、模型不匹配和仅有偏好的事件不计入执行指标。日志不存原始提示词，无法还原历史输入。

### 采用候选参数前先验收

```bash
node eval/replay.mjs --check
node eval/replay.mjs --check --compare-vnext
node eval/evolve.mjs --dry-run --seed 20261212
node eval/evolve.mjs --out-dir ~/amr-review
```

[实验](eval/experiment.mjs)检查硬约束违规、漏荐，以及关键任务的分类、标注区间、HOLD、模型档位或思考强度退化。[演进脚本](eval/evolve.mjs)按语义组做五折验证，搜索 `qualityShift`、`maxPhysicsPenalty` 和 `temperature`。配对语义组做 2,000 次自助重采样。折外效用差的 95% 区间下界必须大于零，保留集效用不能下降，安全检查必须通过，指定的日志也必须存在。检查 `valid` 和 `reviewRequired`，人工审阅后再合并 `vnext`。脚本不会自动部署。

## 工作原理

### 决策顺序

1. 解析宿主选项、模型库、偏好、目录和白名单，查找会话锁。
2. 分离目标与材料，计算任务、失败影响、歧义、思考强度和窗口需求。显式 `shadow` 或 `active` 可读取工作区和健康信号。
3. 剔除退役模型和不满足模态、工具、窗口或预算要求的候选。原因见 `filteredOut`。
4. 按质量、费用和速度排序。`balanced` 权重为 52/33/15。`max` 使用 `quality`。按需校准，启用扩展后模拟会话负载并检查端点健康。
5. 应用 HOLD。`active` 对中高影响、HOLD、`max`、预算、工具、媒体或长上下文任务保护 `off` 的首选档位。新会话可考虑同档健康备选。
6. 返回推荐和协议参数。显式要求时锁定，`active` 带会话 ID 时自动锁定。已有锁须先复核再返回。宿主负责应用结果。JavaScript 调用 `await routeOnline(prompt, options, store)` 时应复用同一个 `SessionLockStore`。单独调用 `decide(prompt, options)` 不管理会话锁。

### 快，也要守住底线

- 先做硬过滤，再打分。软扣分不能让已淘汰的模型重新入选。
- HOLD 只能在合规候选中优先选高档。
- 影子预测不替换原策略推荐。已有会话锁优先。
- 没有健康备选也可以返回空值。换模型前先开新会话。

### 源码地图

| 文件 | 职责 |
| --- | --- |
| [router.mjs](router.mjs) · [mcp-server.mjs](mcp-server.mjs) | CLI、Hook、`decide`、`routeOnline`、排序与协议映射 · stdio 工具 |
| [catalog.json](models/catalog.json) · [metadata.mjs](lib/metadata.mjs) | 供应商快照 · 可公开字段与 ID |
| [clients.mjs](lib/clients.mjs) · [register-mcp.mjs](scripts/register-mcp.mjs) | 客户端发现、Codex 设置 · MCP 注册 |
| [task-profile.mjs](lib/task-profile.mjs) · [context.mjs](lib/context.mjs) · [workspace-radar.mjs](lib/workspace-radar.mjs) | 意图与思考强度 · 输入约束 · Git 汇总信号 |
| [physics-sim.mjs](lib/physics-sim.mjs) · [calibration.mjs](lib/calibration.mjs) | 逐轮仿真与前沿 · 后验估计与调分边界 |
| [session-lock.mjs](lib/session-lock.mjs) · [session-guard.mjs](lib/session-guard.mjs) · [lock-proxy.mjs](lib/lock-proxy.mjs) | 别名与锁定 · 熔断与重试建议 · HTTP 改写 |
| [feedback.mjs](lib/feedback.mjs) · [evaluate.mjs](eval/evaluate.mjs) · [replay.mjs](eval/replay.mjs) | 事件存储 · 评分与归因 · 回放报告 |
| [fixtures.mjs](eval/fixtures.mjs) · [capture-baseline.mjs](eval/capture-baseline.mjs) | 分组输入与摘要 · 历史预测 |
| [experiment.mjs](eval/experiment.mjs) · [evolve.mjs](eval/evolve.mjs) | 配对比较 · 离线调参与评审 |
| [install.sh](install.sh) · [install.ps1](install.ps1) · [SKILL.md](skills/model-router/SKILL.md) | 各平台安装器 · 可选的 Agent 指令 |

## 安装与接入

需要 [Node.js ≥18](package.json)。运行时外部依赖为零，可跳过 `npm install`。以下命令在仓库根目录执行。注册后请保留仓库位置。

```bash
git clone https://github.com/klau65774-droid/agent-model-router.git
cd agent-model-router
node router.mjs clients --installed-only --json
node router.mjs connect --dry-run
```

### 注册全部已检测客户端

任选一个安装器。两者都会检查 Node，并以仓库路径调用 `scripts/register-mcp.mjs --auto --router-dir`。它们写入全局 MCP 配置，不安装 Skill，注册失败会返回失败状态。只接入指定客户端时，跳过这两个安装器。

**macOS / Linux / Git Bash** · [install.sh](install.sh)

```bash
bash install.sh
```

**Windows PowerShell** · [install.ps1](install.ps1)

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

### 按客户端注册

[注册脚本](scripts/register-mcp.mjs)与 `connect` 共用写入逻辑。先预览，再按需选择命令。显式指定 ID 可以创建缺失配置。上表中支持项目级的 11 款客户端均可使用 `--scope project --project-dir` 指向目标项目目录。

```bash
node scripts/register-mcp.mjs --list --json
node scripts/register-mcp.mjs --auto --dry-run
node scripts/register-mcp.mjs --clients codex,antigravity --dry-run --json
node scripts/register-mcp.mjs --clients codex --profile openai
node scripts/register-mcp.mjs --clients antigravity --profile all
node router.mjs connect --scope project --project-dir . --clients codex,antigravity --dry-run
```

以下每行分别对应一个全局配置。

```bash
node router.mjs connect --clients claude-code
node router.mjs connect --clients kimi-code
node router.mjs connect --clients gemini-cli
node router.mjs connect --clients qwen-code
node router.mjs connect --clients opencode
node router.mjs connect --clients cursor
node router.mjs connect --clients windsurf
node router.mjs connect --clients vscode
node router.mjs connect --clients trae
node router.mjs connect --clients cline
node router.mjs connect --clients roo-code
node router.mjs connect --clients zed
node router.mjs connect --clients claude-desktop
```

替换已有文件前会在旁边生成 `.bak`，后续操作可能覆盖它。注册遇到损坏的 JSON 或 JSONC 会拒绝写入，非预览模式另存 `.corrupt.bak`。JSONC 会重写为 JSON，注释会丢失。Codex 更新指定 TOML 表及其子表。分享或恢复备份前先检查内容。

### 手动配置 MCP

将 `<repo-root>` 换成仓库实际所在目录。已有配置只合并同名服务项。重启或重新加载客户端。

**Codex CLI** · `~/.codex/config.toml`

```toml
[mcp_servers.agent-model-router]
command = "node"
args = ["<repo-root>/mcp-server.mjs", "--profile", "openai", "--client", "codex"]
```

**Google Antigravity** · `~/.gemini/config/mcp_config.json`

```json
{
  "mcpServers": {
    "agent-model-router": {
      "command": "node",
      "args": ["<repo-root>/mcp-server.mjs", "--profile", "all", "--client", "antigravity"]
    }
  }
}
```

### 可选 Skill 与 Claude Code Hook

通过宿主的 Skill 目录加载 [`skills/model-router/SKILL.md`](skills/model-router/SKILL.md)。它说明何时调用 `route_prompt`、如何理解 HOLD，以及何时改用 CLI 或跳过建议继续工作。Claude Code 可在目标目录未被占用时复制。

```bash
mkdir -p ~/.claude/skills
test -e ~/.claude/skills/model-router || cp -R skills/model-router ~/.claude/skills/
```

```powershell
if (-not (Test-Path ~/.claude/skills/model-router)) {
  New-Item -ItemType Directory -Force ~/.claude/skills | Out-Null
  Copy-Item -Recurse ./skills/model-router ~/.claude/skills/
}
```

要在提交提示词时得到建议，可将以下 Hook 合并到 `~/.claude/settings.json`，替换路径占位符。[Hook 入口](router.mjs)接受 `prompt` 或 `message`、`context`，以及 `session_id` 或 `sessionId`。它通过 `additionalContext` 提供建议。出错或仅有不足 8 个字符的提示词时返回 `{}`。

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {"hooks": [{"type": "command", "command": "node \"<repo-root>/router.mjs\" hook --profile claude"}]}
    ]
  }
}
```

### 安装后验证

```bash
node router.mjs policy
node router.mjs decide "Extract the customer IDs." --profile claude --mode off --json
```

确认策略版本为 `rules-v3.3.0`，`profile.taskType.value` 为 `extract`。用 `clients` 查看 `registered`，再从宿主验证 `tools/list`。注册让工具可用。让宿主在首轮前调用 `route_prompt` 并应用会话锁，接入就完成了。

## 完整速查

### CLI 命令与参数

在 `node router.mjs` 后接子命令。[包入口](package.json)为 `agent-model-router` 和 `amr`。未给子命令时，[解析器](router.mjs)默认执行 `decide`。像参数一样以短横线开头的提示词可走 UTF-8 标准输入，或放在 `--` 后。npm 脚本在 `--` 后传参，例如 `npm run decide -- "Extract IDs." --json`。

| 命令或范围 | 参数或输入 | 结果 · npm 脚本 |
| --- | --- | --- |
| `decide [prompt]` | `--json` `--session ID` `--lock` `--lock-file path` `--force-reroute` | 文本或 JSON 决策 · `decide` |
| `explain [prompt]` | `--session ID` `--lock-file path` | JSON 评分拆解，不建新锁 · `explain` |
| `hook` | 标准输入 JSON，`--session ID` `--lock` `--lock-file path` | `UserPromptSubmit` 建议 |
| `decide`、`explain`、`hook` | `--mode` (`off` / `shadow` / `active`) `--context path` `--project-dir dir` `--calibrate` `--log path` | 模式、任务、可信根目录、反馈校准 |
| `decide`、`hook` | `--record` `--shadow` `--rotate monthly` | 记录 UUID 或写入影子建议。用 `--shadow` 时 CLI 仅打印编号行，Hook 返回 `{}`。 |
| `models` 及以上三个路由命令 | `--profile name` `--preset name` `--config path` `--allowed-models id,id` | `models` 输出解析后的 JSON 目录。偏好参与排序。 |
| `policy` | `--config path` | 规则、快照与模型库 · `policy` |
| `feedback [file]` | JSON 文件或标准输入，`--log path` `--rotate monthly` | 已记录路由的 JSON 回执 |
| `stats` | `--days N` `--since ISO` `--log path` | JSON 计数及各策略指标 · `stats` |
| `rotate-log` | `--log path` | 按 UTC 月份拆分主日志，分片发布后清空主日志 |
| `clients` | `--clients id,id` `--installed-only` | 只读检查 · `clients` |
| `connect` | `--clients id,id` `--profile name` `--dry-run` | 注册指定或已检测的客户端 · `connect` |
| `disconnect` | `--clients id,id` `--dry-run` | 移除指定服务项，默认移除该范围内所有已注册项 |
| `lock-client codex` | `--model ID` `--effort level` `--dry-run` | 写入顶层默认值 · `lock-codex` |
| `unlock-client codex` | `--restore-backup` `--dry-run` | 移除思考强度或恢复文件 |
| 以上五个客户端命令 | `--scope` (`global` / `project`) `--project-dir dir` `--json` | 默认全局，项目根目录默认取当前工作目录 |
| `lock-proxy` | `--upstream URL` `--model ID` `--effort level` `--protocol name` `--port N` `--json` | 回环监听，默认端口 8787，0 自动分配 · `lock-proxy` |
| [`scripts/register-mcp.mjs`](scripts/register-mcp.mjs) | `--list` / `--inspect`、`--auto`、`--clients id,id`、`--uninstall`、`--router-dir dir`、`--profile name`、`--scope`、`--project-dir`、`--dry-run`、`--json` | 原生注册。旧版双位置参数 `<configPath> <routerDir>` 写入单个 stdio JSON 配置。 |

偏好可选 `balanced`、`quality`、`budget` 和 `speed`。配置锁和代理在四档思考强度之外还接受 `xhigh`，默认 `high`。代理协议可选 `auto`、`openai-responses`、`openai-chat` 和 `anthropic`。表中参数取值之间的斜杠代表任选其一。

### MCP 工具

`node mcp-server.mjs` 或 `npm run mcp` 启动[按行分隔的 stdio JSON-RPC 服务](mcp-server.mjs)，协议版本 `2024-11-05`。启动参数为 `--config path`、`--profile name` 和 `--client id`。模型库优先级依次为工具显式参数、启动参数、配置文件、客户端推断，最后回退到 `kimi`。`initialize` 可从 `clientInfo.name` 推断。将 `result.content[0].text` 解析为 JSON。若有 `result._meta`，其中包含 `escalationAdvice` 和 `degraded`。

| 工具 | 参数 | 操作与返回字段 |
| --- | --- | --- |
| `route_prompt` | `prompt` 或 `context.goal` / `context.taskType`，`context`、`profile`、`preset`、`availableModels[]`、`mode`、`sessionId`、`lock`、`forceReRoute`、`record`、`calibrate` | `profile`、`recommendation`、`ranking`、`filteredOut`、`policy`、`routeId`，可选 `lock`、`recording`、`vnext`、`escalationAdvice` |
| `list_models` | `profile`、`availableModels[]` | 返回 ID、别名匹配、供应商、协议、能力、工具、窗口、价格、速度和退役标记的数组 |
| `record_feedback` | `routeId`、`actualModel`、`adopted`、`outcome`、`metrics` | 追加反馈，返回 `recorded`、`routeId`、`policyVersion`。 |
| `get_routing_stats` | `days`、`since`、`policyVersion` | `totalRoutes`、`missing`、`malformed`、`orphaned`、`shadowRoutes`、`unmatchedExecutions`、`adoptionOnly`，`policies` 含计数、平均费用和 P50/P95 |
| `explain_route` | `prompt` 或结构化目标或类别，`context`、`profile`、`preset`、`availableModels[]`、`mode`、`sessionId`、`calibrate` | 只读返回 `taskSummary`、`winner`、`candidates`、`holdGate`、`constraints`、`filteredOut` 和可选 `whitelist` |
| `detect_clients` | `scope`、`clients[]`、`installedOnly` | `currentClient`、`inferredClientProfile`、`configuredProfile`、`scope`、`totalSupported`、`installedCount`、`registeredCount`，`clients` 中 `configPath: null` |
| `pin_model` | 必填 `model`，可选 `sessionId`、`effort`、`availableModels[]` | 返回 `pinned`、`lock`。默认使用 `default` 和 `high`。 |
| `unlock_session` | 可选 `sessionId` | 省略时只列 `activeLocks`，传入时返回摘要化的 `sessionId`、`unlocked` 和剩余 `activeLocks` |

向同一个服务进程逐行发送以下消息。

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"codex-cli","version":"0.1.0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"route_prompt","arguments":{"prompt":"Review this PR.","availableModels":["gpt-6-luna","gpt-6.2-astra"],"sessionId":"s1","lock":true}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"unlock_session","arguments":{"sessionId":"s1"}}}
```

### 评测、回放与演进脚本

[真实修复任务配对评测](docs/paired-evaluation.md)在同一批任务上对比自动路由与固定旗舰的首试修复率和回归率。另有 500 题 SWE-bench Verified 历史回放，历史模型使用兜底画像，结果无法代表当前目录的实测表现。

`--mode active --preset balanced` 下，新会话中的 high 档代码修复有具体故障证据时，优先考虑质量达到最佳可行候选 75% 或 90% 的模型。两个比例是启发式阈值。默认影子模式可通过 `vnext.projectedWinner` 预览变化。[修复选模诊断与对比](docs/repair-routing.md)包含解决率和费用变化。

| 入口 | 参数 | 行为 |
| --- | --- | --- |
| [eval/evaluate.mjs](eval/evaluate.mjs) | `node eval/evaluate.mjs` | JSON 汇总、Brier、ECE、模型一致数与退化项 |
| [eval/replay.mjs](eval/replay.mjs) · `npm run replay` | `--split` (`tuning` / `holdout`) `--check` `--compare-vnext` `--feedback path` `--out path` | Markdown 输出到标准输出或文件。`--check` 必须包含保留集。显式指定的日志缺失会报错。 |
| [eval/capture-baseline.mjs](eval/capture-baseline.mjs) · `npm run baseline` | `--router path` `--mode` (`off` / `shadow`) `--out path` | 校验 Git 历史源码或本地副本的 SHA-256，输出 JSON。拒绝写入以 `baseline.json` 结尾的路径。 |
| [eval/paired.mjs](eval/paired.mjs) · `npm run paired --` | `plan --manifest FILE` 或 `grade --manifest FILE --attempts FILE [--check]` | 冻结选模或评分。可信宿主可调用 [runPairs](eval/paired-run.mjs) 采集结果。 |
| [eval/verified-replay.mjs](eval/verified-replay.mjs) | `DATA_DIR [--out NEW_FILE]` | 离线关联已固定版本的公开逐题结果。 |
| [eval/repair-diagnostics.mjs](eval/repair-diagnostics.mjs) | `DATA_DIR` | 对两组候选做同价、同速、会话惩罚与提示词对照，不读取成败标签。 |
| [eval/evolve.mjs](eval/evolve.mjs) | `--dry-run` `--seed N` `--feedback path` `--out-dir dir` | 打印补丁与报告。导出生成 `candidate-tuning-patch.json` 和 `evolution-report.md`，拒绝覆盖同名产物。 |
| [eval/experiment.mjs](eval/experiment.mjs) | `experiment`、`compare`、`safetyLoss`、`metrics` | 回放与调参共用的库，无独立命令行入口。 |
| [eval/fixtures.mjs](eval/fixtures.mjs) | `loadCases`、`caseInput`、`prediction` | 校验 ID、分组和标注区间。展开材料，提取类型、模型、档位、思考强度和 HOLD。 |

### 配置、环境变量与本地状态

| 设置或路径 | 默认值与作用 |
| --- | --- |
| `--config router.config.json` | 显式加载 UTF-8 JSON 对象。CLI 的 `profile` 默认 `kimi`，`preset` 默认 `balanced`。可传 `models`、`availableModels`、`vnext`。命令行和工具参数覆盖对应默认值。 |
| `--context task.json` | 单个任务的[结构化上下文](lib/context.mjs)。MCP 和 Hook 直接接受 `context`。 |
| `vnext.mode` | 省略时只做内存影子预测，不自动扫描或读取守卫。`off` 关闭扩展。显式 `shadow` 读取信号，`recommendation` 沿用原选择，`vnext.projectedWinner` 供对照。`active` 对新选择应用调整，并可能写入守卫历史。 |
| `vnext.radar`、`guard`、`structural`、`prewarm` | 显式启用扩展时默认打开探测与守卫。结构采样和预热默认关闭。`timeoutMs` 为 45，`cacheMs` 为 500。MCP 启动预热预算 1,500 毫秒，1 秒后按需刷新，2 秒失效。`cacheMs: 0` 禁用复用。 |
| `vnext` [仿真参数](lib/physics-sim.mjs) | `maxTtftMs` 1500，`maxSessionLatencyMs` 90000，`maxSessionCostUsd` 0.15，`maxPhysicsPenalty` 6，`qualityShift` 0，`temperature` 1，`promptCacheHitRatio` 默认取 `context.cacheHitRate` |
| `AMR_FEEDBACK_LOG` | `~/.agent-model-router/feedback.jsonl`。`--log` 优先。`--record` 记录推荐。`--shadow` 强制影子模式并写入影子事件。 |
| `AMR_LOG_ROTATION` | 默认 `none`。`monthly` 写入 `feedback-YYYY-MM.jsonl`。`--rotate` 优先。统计合并主日志及分片。 |
| `AMR_SESSION_LOCK_FILE` | CLI / Hook 默认用 `~/.agent-model-router/session-locks.json`。`--lock-file` 优先。MCP 用内存。 |
| `<log>.<workspaceHash>.guard.json` | 与日志同目录，保存请求特征摘要、数值和探测租约。守卫、会话和反馈写入使用 `.lock` 文件。 |
| `APPDATA`、`XDG_CONFIG_HOME` | `<xdg>` 取 `XDG_CONFIG_HOME` 或 `~/.config`。`<app>` 在 Windows 取 `APPDATA` 或 `~/AppData/Roaming`，macOS 取 `~/Library/Application Support`，其他平台取 `<xdg>`。 |
| `GIT_TERMINAL_PROMPT`、`GIT_NO_LAZY_FETCH` | 工作区探测为 Git 子进程分别设置 0 和 1。 |
| `AMR_BENCH_COLD`、`GIT_CONFIG_COUNT`、`GIT_CONFIG_KEY_<n>`、`GIT_CONFIG_VALUE_<n>` | 仅测试使用。`AMR_BENCH_COLD=1` 禁用首组压测缓存。带编号的设置只让 Git 信任临时测试仓库。 |
| `HOME`、`USERPROFILE`、`LOCALAPPDATA` | 测试用来隔离安装目录。运行时主目录取自 Node 的 `homedir()`。 |

要对照原首选和影子首选，把以下内容存为 `router.config.json`，再查看 `winner` 与 `vnext.projectedWinner`。

```json
{
  "profile": "all", "preset": "balanced",
  "vnext": {
    "mode": "shadow", "radar": true, "guard": true,
    "structural": false, "prewarm": false, "timeoutMs": 45, "cacheMs": 500
  }
}
```

```bash
node router.mjs explain "Review this PR." --config router.config.json
```

## 测试、验证、边界、隐私与许可

### 测试与持续集成

```bash
npm test
node eval/evaluate.mjs
node eval/replay.mjs --check
node eval/replay.mjs --check --compare-vnext
node eval/evolve.mjs --dry-run
```

[Router checks](.github/workflows/router-checks.yml) 在拉取请求和手动触发时运行，覆盖 Ubuntu、macOS、Windows 及 Node 18.20.8、24.14.0。还会分别以 `off` 和 `shadow` 重建历史策略预测，与冻结 JSON 做深比较。完整克隆可提供所需历史源码。[宿主集成记录](docs/integration-test.md)列出了当时验证的版本和模拟端点。

| 测试文件 | 项数 | 检查内容 |
| --- | ---: | --- |
| [router.test.mjs](test/router.test.mjs) | 16 | 意图边界、思考强度、HOLD、硬过滤、协议、校准 |
| [clients.test.mjs](test/clients.test.mjs) | 7 | 发现、叠加配置、JSONC、注册、备份、旧版模式 |
| [session-lock.test.mjs](test/session-lock.test.mjs) | 5 | 别名、兜底、白名单、冲突、重载与解锁 |
| [lock-proxy.test.mjs](test/lock-proxy.test.mjs) | 5 | Codex 恢复、回环绑定、请求改写与 SSE |
| [integration.test.mjs](test/integration.test.mjs) | 17 | CLI、Hook 与 MCP 往返，轮转、归因及错误处理 |
| [audit-regressions.test.mjs](test/audit-regressions.test.mjs) | 18 | 预算等值、协议一致性、反馈更正、轮转中断和安装器 |
| [chaos-and-evolution.test.mjs](test/chaos-and-evolution.test.mjs) | 21 | 预测指纹、损坏状态、隐私、Git 超时、仿真、熔断、并发锁与确定性调参 |
| [paired.test.mjs](test/paired.test.mjs) · [paired-run](test/paired-run.test.mjs) · [paired-grade](test/paired-grade.test.mjs) · [verified-replay](test/verified-replay.test.mjs) | 14 | 任务计划、宿主执行接口、配对首试评分、历史回放 |
| [repair-routing](test/repair-routing.test.mjs) · [repair-diagnostics](test/repair-diagnostics.test.mjs) | 8 | 修复意图、相对质量、校准、硬约束、会话锁和诊断 |
| [repair-utility](test/repair-utility.test.mjs) · [repair-invariants](test/repair-invariants.test.mjs) · [session-cost](test/session-cost.test.mjs) · [usability-fixes](test/usability-fixes.test.mjs) | 20 | 冻结 B7 修复效用、会话成本预测、中文与预算路由修复 |
| [aa-live-recommender](test/aa-live-recommender.test.mjs) · [mcp-live-recommender](test/mcp-live-recommender.test.mjs) · [auto-proxy](test/auto-proxy.test.mjs) | 28 | 双通道 AA 五维评分、会话显式门控 MCP、平台可用池与单模型会话锁 `auto-proxy` |

全部 159 项测试通过（`node --test`），包含一个 320 文件的 Git 测试仓库。计时测试要求两组各 50 次路由的 p99 均低于 60 毫秒，其中一组使用预热数据。

### v2.4.0 新增能力：类 Grok Auto 代理、五维实时 AA 与本地 INT8 ONNX

- **平台收敛 `auto-proxy`（[lib/auto-proxy.mjs](lib/auto-proxy.mjs) · [lib/platform-pool.mjs](lib/platform-pool.mjs)）**：本机回环透明代理（`node router.mjs auto-proxy --upstream <url> --client codex --allowed-models ...`），支持 OpenAI Responses、OpenAI Chat 与 Anthropic Messages 协议。**首轮**仅在当前平台可用模型池中选定 1 个模型并锁死，**同一会话后续补充提示词绝不换模型**（保护前缀缓存），仅动态调整该模型的思考强度（`low / medium / high / xhigh / max`）。
- **五维实时 Artificial Analysis + 本地 INT8 ONNX（[lib/aa-client.mjs](lib/aa-client.mjs) · [lib/joint-recommender.mjs](lib/joint-recommender.mjs) · [neural/](neural/)）**：按基础规格、智能能力、推理性能、成本经济性、安全与可靠性五个维度评估 `(Model × Effort)`，支持双通道实时同步（`sync-aa` / `serve`）与可选本地 CPU INT8 ONNX Cross-Attention 决策模型（训练/推理脚本见 `neural/`，大权重文件不入库，启动时按 [router-5dim-neural.v1.json](neural/artifacts/router-5dim-neural.v1.json) 校验 SHA-256）。
- **会话门控实时 MCP 工具（[lib/mcp-live-session.mjs](lib/mcp-live-session.mjs)）**：`live_recommender_session`、`recommend_models_live`、`sync_aa_models` 默认关闭且 fail-closed，仅在当前会话显式传入 `confirmUserRequest: true` 时启用，默认自动收敛至当前宿主平台模型池并支持 `lockModelPerSession: true`。

### 隐私与本地状态

路由、客户端检查、反馈和离线回放都不请求模型。[客户端检查](lib/clients.mjs)读取本地配置文件，只提取指定字段。CLI 用 `[local]` 隐藏路径，预览使用 `<router>`。实际注册项含解析后的路径。备份复制整个文件，可能包含凭据。配置、日志、锁、守卫文件和备份都应留在 Git 之外。标识符请使用非敏感值。

[日志](lib/feedback.mjs)保存路由元数据、执行结果和指标来源，不存原始提示词、目标或材料。工作区探测只返回汇总值。Hook 和 MCP 结果由宿主决定如何发送。[代理](lib/lock-proxy.mjs)会把请求体和请求头（含授权信息）转发给指定上游。请使用可信端点。

### 已知边界

- 多层否定与未标记的原文可能干扰分类。请单独提供目标。
- 目录价格、速度和能力均为快照。路由器无法核实配额或对账。
- 会话锁依赖宿主配合和稳定 ID。MCP 进程重启后内存锁消失。缓存是否复用由供应商决定。
- Git 可能超出扫描预算。代理会缓冲请求，无法改写的载荷将直接透传。

### 卸载

1. 恢复客户端原基址，按 Ctrl+C 停止代理。若改过 Codex 默认值，请在**再次写入配置前**核对备份，只恢复确实需要的版本。
2. 在注册时使用的范围内预览移除操作。核对目标后去掉 `--dry-run`。省略 `--clients` 会移除该范围内全部路由器注册项。各项目根目录要分别处理。

```bash
node router.mjs disconnect --clients codex,antigravity --dry-run
node scripts/register-mcp.mjs --uninstall --scope project --project-dir . --dry-run
node router.mjs clients --json
```

3. 只移除自己添加的 Hook 和 Skill。重载客户端，逐个范围确认 `registered: false`。[取消注册](lib/clients.mjs)会保留仓库、备份和本地状态。不再需要时再单独归档或移除。

### 许可

[MIT](LICENSE) · Copyright (c) 2026 klau65774-droid
