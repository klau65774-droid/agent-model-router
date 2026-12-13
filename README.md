# agent-model-router

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js ≥ 18](https://img.shields.io/badge/node-%E2%89%A518-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)
[![MCP Server](https://img.shields.io/badge/MCP-stdio-blueviolet)](mcp-server.mjs)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)](install.sh)

**[English README](README_EN.md)** · An offline, zero-dependency routing engine with CLI, MCP stdio, 15-client MCP auto-connector (including Codex CLI & Google Antigravity), client model whitelisting, session pinning, and Claude Code Hook.

---

把「Kimi 决策台」的路由引擎做成可嵌入各类编码 Agent 的零依赖工具包。
输入一条提示词 → 输出**主/次任务画像 + 推荐模型 + 四档思考强度（`low`/`medium`/`high`/`max`）+ 按 Provider 协议映射的 API 参数**。

- 零依赖：Node ≥ 18 即可运行，无需 `npm install`、无需联网
- 三种嵌入形态：**CLI** / **MCP server** / **Claude Code Hook**
- **15 款 AI 客户端自动扫描与原生 MCP 接入**：涵盖 **OpenAI Codex CLI**（`~/.codex/config.toml` + `.config.toml` profile）、**Google Antigravity**（`~/.gemini/config/mcp_config.json` / `.agents/mcp_config.json`）、Claude Code、Kimi Code、Gemini CLI、Qwen Code、OpenCode、Cursor、Windsurf、VS Code、Trae、Cline、Roo Code、Zed、Claude Desktop；自动 `.bak` 备份，严格不读取或输出任何 API Key、Token 或 `env` 密钥
- **客户端模型白名单 + 会话定死锁**：支持传入 `availableModels` / `--allowed-models` 严格只从当前客户端实际可用模型中选出 1 个（自动做别名归一化，未收录模型按族系兜底不丢弃），并通过 `lock: true` / `pin_model` 在整个会话内定死模型与思考档位以保护前缀缓存，硬约束失效时保留原锁，返回空推荐和新会话建议
- 外置多 Provider 模型库（[`models/catalog.json`](models/catalog.json)）：内置中美 10 大 AI Agent 厂商共 32 个模型：中国（`kimi`、`deepseek`、`qwen`、`glm`、`minimax`、`doubao`，汇总 `cn`）与美国（`claude`、`openai`、`gemini`、`xai`，汇总 `us`），以及跨区汇总 `all`，按 Provider 协议自动映射 API 参数
- 支持本地反馈按月轮转、零依赖经验贝叶斯（Beta-Binomial）离线校准、固定基线对比和离线回放。[基线对比报告](docs/evaluation.md) · [集成验证](docs/integration-test.md)

## 快速开始

### 一键扫描并接入所有已安装的 AI 客户端（推荐）

```bash
git clone https://github.com/klau65774-droid/agent-model-router.git
cd agent-model-router

# Linux / macOS / Windows Git Bash
bash install.sh

# Windows PowerShell
powershell -ExecutionPolicy Bypass -File install.ps1
```

安装脚本会：检查 Node ≥ 18 → 自动扫描本机已安装的 15 款主流 AI 客户端（含 **Codex CLI** 与 **Google Antigravity**）并按各自原生格式无损合并 MCP 配置（自动 `.bak` 备份，原配置损坏时另存 `.corrupt.bak` 拒绝覆盖）（零 Skill 注入，不向对话上下文写入任何额外提示词）。

### 多客户端发现、接入与卸载（CLI）

支持 **15 款 AI 客户端**（跨 macOS / Linux / Windows，同时支持全局 `global` 与项目级 `project` 作用域）：

- **CLI**：`claude-code`（JSON）、`codex`（TOML + 多 profile 模型提取）、`kimi-code`（JSON `stdio`）、`gemini-cli`（JSON）、`qwen-code`（JSON）、`opencode`（JSONC `mcp`）
- **IDE**：`antigravity`（`~/.gemini/config/mcp_config.json` & `.agents/mcp_config.json`）、`cursor`、`windsurf`、`vscode`（JSONC `servers`）、`trae`、`cline`、`roo-code`、`zed`（JSONC `context_servers`）
- **Desktop**：`claude-desktop`

```bash
# 只读扫描本机全部 15 款客户端状态与声明模型（不修改任何文件，不读取密钥）
node router.mjs clients
node router.mjs clients --installed-only --json

# 预览将要写入的变更（--dry-run 不落盘）
node router.mjs connect --dry-run

# 自动接入所有已检测到的客户端
node router.mjs connect

# 重点接入 Codex 与 Google Antigravity（全局或当前项目级）
node router.mjs connect --clients codex,antigravity
node router.mjs connect --scope project --clients codex,antigravity

# 安全卸载（保留其他 MCP server 与原有配置，先备份 .bak）
node router.mjs disconnect --clients codex
```

### 零上下文模型硬锁（防降智、不装 Skill、0 上下文开销）

为避免在对话上下文里注入 Skill 或多余工具 Schema，可直接在**对话之外**锁死工作模型与思考档位：

```bash
# 1) Codex CLI 配置层硬锁：直接写死 ~/.codex/config.toml 的 model 与 model_reasoning_effort（自动 .bak 备份）
node router.mjs lock-client codex --model gpt-6.2-astra --effort high
node router.mjs unlock-client codex --restore-backup

# 2) 本地零依赖强锁代理（仅监听 127.0.0.1）：强制覆写出站请求的 model 与思考档位，对提示词/消息上下文 0 字节改动
node router.mjs lock-proxy --upstream https://api.openai.com --model gpt-6.2-astra --effort high --port 8787
```

在 `~/.codex/config.toml` 将自定义 Provider 的 `base_url` 指向 `http://127.0.0.1:8787/v1` 后，所有出站请求都会被强制锁定到指定模型与高思考档位，客户端不会静默降档，且不记录任何 API Key 或提示词。

### 客户端模型白名单与会话定死（CLI & MCP）

```bash
# 严格限定只在当前客户端提供的模型列表里选 1 个，并在会话 s1 中定死
node router.mjs decide "帮我重构这个 Go 并发调度器" \
  --allowed-models gpt-5.3-codex,gpt-5.4,claude-sonnet-4-6,gemini-3.1-pro \
  --session s1 --lock --json

# 同一会话保持已定死的模型。--force-reroute 只计算建议，不覆盖原锁
node router.mjs decide "顺便把单测补齐" --session s1 --json
node router.mjs decide "为下次会话重算" --session s1 --force-reroute --json
```

MCP Server 暴露 **8 个工具**：`route_prompt`、`list_models`、`record_feedback`、`get_routing_stats`、`explain_route`、`detect_clients`、`pin_model`、`unlock_session`。

- `route_prompt` 支持 `availableModels: [...]`（硬白名单 + 别名匹配）、`sessionId`、`lock: true`、`forceReRoute: true`
- `pin_model` 可手动把某个会话定死到指定模型与思考档位；`unlock_session` 可解锁或查看当前已锁定会话
- 即使未显式传 `--profile`，服务端也会在 MCP `initialize` 阶段读取 `params.clientInfo.name` 自动推断默认模型库（Codex → `openai`、Antigravity/Cursor/VS Code → `all`、Claude Code → `claude`）

### 新会话决策与风险提示

```bash
# 只读模拟，观察候选、各轮延迟、成本、前沿和熔断原因
node router.mjs explain "审查跨服务权限校验" --mode shadow --profile all
# 在项目根目录为新会话决策，写入脱敏状态并生成反馈编号
node router.mjs decide "修复并发调度器" --mode active --profile all --session task-01 --lock --record --json
# 关闭扩展
node router.mjs decide "整理一段说明" --mode off --json
```

| 模式 | 行为 |
| --- | --- |
| 默认 | 内存中执行 `shadow` 仿真，保留当前规则首选。默认不扫描工作区、不记录状态。 |
| `--mode off` | 只运行现有规则、硬过滤、HOLD 和显式启用的反馈校准。会话锁始终有效。 |
| `--mode shadow` | 增加工作区只读扫描和健康检查，`vnext.projectedWinner` 给出反事实首选。`--shadow` 仍是原有影子日志开关。 |
| `--mode active` | 只在新会话应用工程先验、物理惩罚和同档熔断备选。提供 `sessionId` 时自动锁定，跨进程 CLI 使用哈希化会话键，MCP 的锁保留在进程内。 |

MCP 的 `route_prompt` 和 `explain_route` 可传 `mode`、`sessionId`。出现 `escalationAdvice.shouldStartFreshSession` 时请新建会话，工具结果的 `_meta.escalationAdvice` 提供相同信号。没有更高且健康的合规候选时，`recommendedNextModel` 可以为空。已有锁遇到冲突会返回 `lock.status=constraint_conflict`，不得将建议直接应用在原会话。Hook 只给建议。

`--config` 支持以下可选设置。CLI 可用 `--project-dir` 指定可信工作区，MCP 使用服务进程工作目录。嵌入 JS 时，`await routeOnline(prompt, options, lockStore)` 接入 I/O，同步 `decide` 可用 `context.workspaceRadar` 传入聚合信号。

```json
{
  "vnext": {
    "mode": "shadow", "radar": true, "guard": true, "structural": false, "prewarm": false,
    "timeoutMs": 45, "cacheMs": 500, "maxTtftMs": 1500,
    "maxSessionLatencyMs": 90000, "maxSessionCostUsd": 0.15,
    "maxPhysicsPenalty": 6, "temperature": 1, "qualityShift": 0
  }
}
```

- `profile.workspaceRadar` 给出六层分布、风险、置信度、耗时和降级标志。结构采样默认关闭。Git 不可用时只读有限的索引元数据或浅层目录，不将普通目录文件计作改动。失败后 Git 子进程退避 1 秒。
- Git 启动超过 45 ms 时，常驻 MCP 可选择 `vnext.prewarm: true`。显式 shadow 或 active 的初始化会异步采样，独立上限 1.5 秒，预热不阻塞初始化响应。只复用同一工作区、同一采样设置的成功聚合值。1 秒后按需刷新，满 2 秒失效。未就绪时仍按 45 ms 预算路由。`prewarmed` 和 `ageMs` 表示来源和时效，`cacheMs: 0` 禁用复用。单次 CLI 不启动后台任务。
- 嵌入式宿主可从 `lib/workspace-radar.mjs` 导入 `createWorkspaceRadar`，创建 `const radarSource = createWorkspaceRadar({ cwd, structural: true })`，启动阶段执行 `await radarSource.refresh()`，随后在 `routeOnline` 的 options 中传入相同的 `cwd`、`radarSource`、`vnext: { structural: true }` 和显式模式。处理多轮请求请始终传入同一个 `SessionLockStore` 和稳定的 `sessionId`。
- `vnext.candidates` 含逐轮 TTFT、KV 掉速、峰值上下文、估算美元成本、支配关系、健康状态和惩罚分解。`vnext.roles` 标出四种前沿选择。画像按目录速度和价格推导，均为仿真假设，无画像不扣分。可用 `vnext.promptCacheHitRatio` 覆盖仿真命中率，硬预算仍使用 `context.cacheHitRate`。
- 执行反馈可在原有失败判据旁补充 `outcome.errorCode`，支持 `429`、`rate_limit`、`timeout`、`quota_exhausted`。健康检查读取反馈日志及最近两个分片的有界尾部。跨会话检测仅在显式 active 路由时更新，状态文件与反馈日志同目录，后缀为 `.<工作区哈希>.guard.json`，只含摘要与数值。诊断和影子决策不追加历史。具体限制见[离线评测](docs/evaluation.md)。

锁定时保留客户端 ID 和端点映射摘要，供应商、端点或协议变化会触发约束冲突。Hook 支持 `session_id` 或 `sessionId`，显式 active 模式下用会话摘要跨进程恢复选择。无会话标识时只能给出新会话建议。自定义模型的自由备注、额外键和含路径的显示标签不会传给 MCP。请只用非敏感的协议标识作为模型、工具和策略名。

### 手动使用 CLI

```bash
# 决策（文本输出 / JSON 输出）
node router.mjs decide "帮我重构这个 Python 爬虫，加断点续传"
node router.mjs decide "把这个 JSON 解析成表格" --json

# 指定模型库 / 决策偏好（kimi / deepseek / qwen / glm / minimax / doubao / claude / openai / gemini / xai / cn / us / all）
node router.mjs decide "review this PR" --profile openai --preset quality

# 启用本地反馈日志的经验贝叶斯校准 / 拆解评分 / 统计 / 按月归档
node router.mjs decide "修复并发竞态 bug" --profile claude --calibrate
node router.mjs explain "分析慢查询日志并修复 SQL 索引" --profile all
node router.mjs stats --days 30
node router.mjs rotate-log
```

## 嵌入 Claude Code（UserPromptSubmit Hook & Skill）

在 `~/.claude/settings.json` 加入：

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node <path-to-repo>/agent-model-router/router.mjs hook --profile claude"
          }
        ]
      }
    ]
  }
}
```

## 结构化上下文

宿主可通过 CLI 的 `--context task.json`、MCP 的 `context` 或 Hook stdin JSON 的 `context` 提供如下信息：

```json
{
  "goal": "只从材料提取工单编号",
  "taskType": "extract",
  "inputTypes": ["document"],
  "requiredTools": [],
  "inputTokens": 45000,
  "expectedOutputTokens": 200,
  "cacheHitRate": 0.8,
  "failureImpact": "low",
  "budget": { "maxEstimatedUsd": 0.1 }
}
```

| 字段 | 作用 |
| --- | --- |
| `goal`、`taskType` | 所有字段均可选。`goal` 单独提供任务指令。`taskType` 有效值为 `code`、`agentic`、`reasoning`、`writing`、`translate`、`analysis`、`extract`、`multimodal`、`chat`、`knowledge`。 |
| `inputTypes` | `text`、`code`、`document`、`table`、`json`、`image`、`audio`、`video`。显式列表覆盖模态推断。 |
| `requiredTools` | 要求模型目录中的 `tools` 列表声明全部工具。 |
| `inputTokens`、`expectedOutputTokens`、`cacheHitRate` | 窗口要求以输入输出之和计算；`cacheHitRate`（`0–1`）用于折算提示词缓存命中后的输入成本。 |
| `failureImpact` | `low`、`medium` 或 `high`，与任务复杂度独立。 |
| `budget.maxEstimatedUsd` | 对估算费用设上限。设定预算时须填写 `expectedOutputTokens`，包含可计费的推理 token。对于未计量的全文材料、文档或媒体附件，还须提供包含材料的 `inputTokens`。 |

费用和预算上限等额时，候选仍可通过预算检查。缺少预算必需字段时，`policy.constraints.status` 为 `incomplete`，`missingFields` 列出待补字段。`explain` 和 MCP `explain_route` 将同一结果放在 `constraints`。

CLI、Hook 与 MCP 可使用 `--config` 加载 JSON 对象，含 UTF-8 BOM 的文件也可读取。`profile` 选择内置目录，`preset` 选择 `quality`、`balanced`、`budget` 或 `speed`。内置目录名或偏好拼写错误会报配置错误。提供 `models` 数组时，它将作为候选目录，`profile` 可作为自定义标签。Hook 继续在异常时返回空对象。

## 本地反馈、日志轮转与离线回放

CLI 和注册脚本将本地配置与备份路径显示为 `[local]`，接入预览使用 `<router>` 占位符。实际安装仍写入可执行的完整路径。锁代理状态中的 `upstreamHost` 固定为 `null`。请将自定义反馈文件、会话锁和客户端私有配置保存在仓库外。

CLI 使用 `--record` 获取 `routeId`，或使用 `--shadow` 只记录影子建议；设置环境变量 `AMR_LOG_ROTATION=monthly` 或传 `--rotate monthly` 可按月分片写入（`feedback-YYYY-MM.jsonl`，权限 `0o600`），`readFeedbackLog` 与 `stats` 会自动聚合历史分片。

```bash
node router.mjs decide "提取订单号" --json --record
node router.mjs feedback feedback-request.json
node router.mjs stats --days 30
npm test
node eval/evaluate.mjs
node eval/replay.mjs --check --compare-vnext --out docs/evaluation.md
node eval/evolve.mjs --dry-run
node eval/evolve.mjs --out-dir <empty-directory>
```

`evolve` 将候选配置和报告导出到指定空目录，拒绝覆盖既有文件。可通过 `--seed` 指定种子，`--feedback` 显式传入历史日志。评审通过后手动合并补丁中的 `vnext` 配置，生产参数不会自动更改。

[样例集](eval/cases.jsonl) 与 [冻结基线](eval/baseline.json) 保持与旧版本兼容，可直接对比 `rules-v3.2.0` 相对于初始基线的离线回归结果。

CI 独立验收两代策略。历史源码按 SHA-256 校验，off 和 shadow 的重建结果分别与冻结 JSON 深比较。在线策略另用升级前的 98 条预测指纹验证 `routeOnline`，覆盖类型、首选、档位、思考强度和 HOLD。历史模型目录不会进入线上候选池。
