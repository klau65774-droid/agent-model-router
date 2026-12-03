# agent-model-router

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js ≥ 18](https://img.shields.io/badge/node-%E2%89%A518-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)
[![MCP Server](https://img.shields.io/badge/MCP-stdio-blueviolet)](mcp-server.mjs)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)](install.sh)

**[English README](README_EN.md)** · An offline, zero-dependency routing engine with CLI, MCP stdio and Claude Code Hook entry points.

---

把「Kimi 决策台」的路由引擎做成可嵌入编码 Agent 的零依赖工具包。
输入一条提示词 → 输出**主/次任务画像 + 推荐模型 + 四档思考强度（`low`/`medium`/`high`/`max`）+ 按 Provider 协议映射的 API 参数**。

- 零依赖：Node ≥ 18 即可运行，无需 `npm install`、无需联网
- 三种嵌入形态：**CLI** / **MCP server** / **Claude Code Hook**
- 外置多 Provider 模型库（[`models/catalog.json`](models/catalog.json)）：内置中美 10 大 AI Agent 厂商共 32 个模型：中国（`kimi`、`deepseek`、`qwen`、`glm`、`minimax`、`doubao`，汇总 `cn`）与美国（`claude`、`openai`、`gemini`、`xai`，汇总 `us`），以及跨区汇总 `all`，按 Provider 协议自动映射 API 参数
- 独立输出主/次任务类型、复杂度、需求不明确程度与失败影响；按输入模态、上下文、工具、缓存命中率（`cacheHitRate`）和估算预算筛选候选
- 支持本地反馈按月轮转、零依赖经验贝叶斯（Beta-Binomial）离线校准、固定基线对比和离线回放。[基线对比报告](docs/evaluation.md) · [集成验证](docs/integration-test.md)

## 快速开始

### 一键安装（推荐）

```bash
git clone https://github.com/klau65774-droid/agent-model-router.git
cd agent-model-router

# Linux / macOS / Windows Git Bash
bash install.sh

# Windows PowerShell
powershell -ExecutionPolicy Bypass -File install.ps1
```

安装脚本会：检查 Node ≥ 18 → 注册 MCP 到 **Kimi Code**（`~/.kimi-code/mcp.json`，自动备份原配置）→ 注册到 **Claude Code**（检测到 `claude` CLI 时）→ 安装 Claude Code 技能（`~/.claude/skills/model-router`）。

### 手动使用 CLI

```bash
# 决策（文本输出）
node router.mjs decide "帮我重构这个 Python 爬虫，加断点续传"

# JSON 输出（供程序消费）
node router.mjs decide "把这个 JSON 解析成表格" --json

# 指定模型库 / 决策偏好（kimi / deepseek / qwen / glm / minimax / doubao / claude / openai / gemini / xai / cn / us / all）
node router.mjs decide "review this PR" --profile openai --preset quality

# 启用本地反馈日志的经验贝叶斯校准
node router.mjs decide "修复并发竞态 bug" --profile claude --calibrate

# 拆解路由评分、过滤原因与门控变化
node router.mjs explain "分析慢查询日志并修复 SQL 索引" --profile all

# 查看本地反馈统计 / 手动按月归档日志
node router.mjs stats --days 30
node router.mjs rotate-log

# 查看模型库与路由策略
node router.mjs models --profile gemini
node router.mjs policy

# 影子模式：写入本地反馈日志，stdout 只显示记录编号
node router.mjs decide "提取记录编号" --shadow
```

## 嵌入 Claude Code（三种方式，可叠加）

### ① UserPromptSubmit 钩子（每条提示词自动注入路由建议）

在 `~/.claude/settings.json` 加入：

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node <path-to-repo>/agent-model-router/router.mjs hook --profile kimi"
          }
        ]
      }
    ]
  }
}
```

Claude Code 会收到类似 `[model-router] 任务=code（未校准） 复杂度=42/100 → 推荐模型 …，思考建议 HIGH` 的上下文。无可用候选、无结构化上下文的短提示或异常输入返回 `{}`，对话可继续。默认关闭记录。给命令添加 `--record` 可取得 `routeId`，添加 `--calibrate` 可启用本地历史校准。

### ② MCP server（Agent 主动调用路由、解释与统计工具）

在项目根目录 `.mcp.json`（或 `claude mcp add`）：

```json
{
  "mcpServers": {
    "agent-model-router": {
      "command": "node",
      "args": ["<path-to-repo>/agent-model-router/mcp-server.mjs"]
    }
  }
}
```

MCP Server 暴露 5 个工具：`route_prompt`、`list_models`、`record_feedback`、`get_routing_stats`、`explain_route`。

### ③ 技能（让 Claude 知道何时该路由）

```bash
# Windows
xcopy /E /I "<path-to-repo>\agent-model-router\skills\model-router" "%USERPROFILE%\.claude\skills\model-router"
# macOS / Linux
cp -r ./skills/model-router ~/.claude/skills/
```

## 嵌入 Kimi Code / Codex CLI / Cursor

Kimi Code 在 `~/.kimi-code/mcp.json`（或项目级 `.kimi-code/mcp.json`）注册 `mcp-server.mjs`；Codex CLI 在 `~/.codex/config.toml` 注册：

```toml
[mcp_servers.agent-model-router]
command = "node"
args = ["<path-to-repo>/agent-model-router/mcp-server.mjs"]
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

## 输出契约（`rules-v3.2.0`）

```jsonc
{
  "policyVersion": "rules-v3.2.0",
  "routeId": null,
  "profile": {
    "taskType": { "value": "code", "confidence": 0.88, "confidenceKind": "heuristic", "calibration": "uncalibrated" },
    "secondaryTaskTypes": [],
    "complexity": { "value": 42, "kind": "heuristic", "calibration": "uncalibrated" },
    "ambiguity": { "value": "low", "reasons": [], "missingFields": [] },
    "failureImpact": { "value": "low" },
    "stakes": "low",
    "effort": { "value": "high" },
    "hold": false,
    "holdMode": "none",
    "holdReasons": []
  },
  "recommendation": {
    "model": "kimi-k2.8-preview",
    "provider": "kimi",
    "score": 84.2,
    "scoreKind": "heuristic", // 启用 --calibrate 且样本 >= 20 时为 "calibrated"
    "calibration": "uncalibrated", // 校准后为 "empirical_bayes"
    "effort": "high",
    "apiParams": { "reasoning_effort": "high" },
    "successProbability": { "value": null, "status": "uncalibrated" }
  },
  "ranking": [],
  "filteredOut": [],
  "policy": {}
}
```

## 本地反馈、日志轮转与离线回放

CLI 使用 `--record` 获取 `routeId`，或使用 `--shadow` 只记录影子建议；设置环境变量 `AMR_LOG_ROTATION=monthly` 或传 `--rotate monthly` 可按月分片写入（`feedback-YYYY-MM.jsonl`，权限 `0o600`），`readFeedbackLog` 与 `stats` 会自动聚合历史分片。

```bash
node router.mjs decide "提取订单号" --json --record
node router.mjs feedback feedback-request.json
node router.mjs stats --days 30
npm test
node eval/replay.mjs --check --out docs/evaluation.md
```

[样例集](eval/cases.jsonl) 与 [冻结基线](eval/baseline.json) 保持与旧版本兼容，可直接对比 `rules-v3.2.0` 相对于初始基线的离线回归结果。
