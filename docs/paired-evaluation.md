# 真实代码修复的配对评测

同一条缺陷报告分别交给自动路由与预先指定的旗舰模型。两边从同一提交独立开始，工具、环境、测试和预算相同，首轮选定模型后沿用到任务结束。一次尝试指一次完整的代理任务，允许多轮调用。

| 证据 | 可以回答 | 不能据此推断 |
| --- | --- | --- |
| `paired-first-attempt` | 当前目录中，两个方案各自第一次能修好多少题，多少题破坏原有行为 | 未执行任务的结果，未记录的账单和耗时 |
| `historical-model-only` | 按当前规则选定历史模型后，公开记录中有多少题解决 | 当前目录的成功率、独立复验的测试结果或回归率 |

## 架构

```mermaid
flowchart TD
  M[任务清单和固定旗舰] --> P[校验清单并固定策略与模型快照]
  P --> A[全候选集选模]
  P --> B[仅允许指定旗舰]
  A --> X[独立会话与干净工作区 A]
  B --> Y[独立会话与干净工作区 B]
  X --> R[宿主报告实际模型、环境和测试计数]
  Y --> R
  R --> J[逐条核验并保存 JSONL]
  J --> S[重建计划，按题配对首试，统计胜负与回归]
  I[公开问题描述] --> D[冻结历史候选选模结果]
  D --> H[按题关联公开判定，独立出表]
  V[已固定的三份公开判定] --> H
```

### 1. 预登记与选模

[buildPlan](../eval/paired.mjs) 使用本地 `decide` 的 `active` 模式和 `balanced` 预设。只把 prompt 交给路由器，禁用外部反馈输入，不扫描工作区。两组共享思考档位规则，固定组只允许指定的旗舰。正式计划要求至少两个互异、在当前目录中精确匹配且未退役的 ID。调用前由宿主确认可用性。

以下为格式示例。真实批次中替换为具体的仓库、提交、测试数与环境指纹。将清单和运行数据放在仓库外或已忽略的 `tmp/` 下。

```json
{
  "schemaVersion": 1,
  "flagship": "gpt-6.2-astra",
  "availableModels": ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-astra"],
  "tasks": [{
    "id": "bug-001",
    "repo": "example/parser",
    "baseCommit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "prompt": "Fix the bug in the parser for empty input.",
    "failToPass": 1,
    "passToPass": 2,
    "environmentHash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  }]
}
```

`failToPass` 是修复前会失败的目标测试数，`passToPass` 是原先已通过的回归测试数。两者都必须大于零。宿主先在干净基线复验这两个集合，按固定顺序对环境、测试标识、执行器版本、工具和资源上限等计算 SHA-256，存为 `environmentHash`。正式跑分应固定镜像内容摘要。摘要相同只说明报告的标识一致，无法替代运行隔离和原始测试证据。

```bash
node eval/paired.mjs plan --manifest tmp/paired-manifest.json --out tmp/paired-plan.json
```

计划对每题记录 `taskHash`、环境摘要、两组模型和思考档位。批次的 `planHash` 绑定任务、顺序、候选模型参数、路由选项与策略版本。输出不含原文、仓库或提交，任务 ID 仍会公开，需使用非敏感值。两组选择同一模型时仍需独立执行。

### 2. 宿主执行

可信宿主可调用 [runPairs](../eval/paired-run.mjs)，也可提供来自独立执行器的等价 JSONL。库本身不安装依赖、不请求供应商、不执行清单中的代码。下例中的 `execute` 由宿主提供。

```js
import { runPairs } from './eval/paired-run.mjs'

export async function evaluateRepairs(manifest, execute) {
  return runPairs(manifest, { execute, out: 'tmp/attempts.jsonl' })
}
```

每次回调仅接收 `{ id, repo, baseCommit, prompt, model, effort, sessionId }`。相邻任务交替交换两组的执行顺序。每次生成独立会话 ID。宿主按 id 加载预登记环境，从干净副本开始，禁止两次运行共享补丁或答案。评测器保留测试集与参考答案，宿主在生成补丁后独立执行测试。

完成的回调返回以下字段，示例数值仅用于说明结构。

```json
{
  "actualModel": "gpt-6.2-astra",
  "actualEffort": "high",
  "actualEnvironmentHash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "status": "completed",
  "tests": {
    "failToPass": { "passed": 1, "failed": 0, "skipped": 0 },
    "passToPass": { "passed": 2, "failed": 0, "skipped": 0 }
  }
}
```

实际模型、思考档和环境摘要由宿主实测并上报，不能用计划值代填。没有产出补丁用 `no_patch`，可确认身份与环境的基础设施故障用 `infra_error`，两者均省略 `tests`。无法核实执行身份时中止并保留缺失状态。执行桥在请求宿主前独占新建文件，逐条校验并写入，异常中止时已完成的行可单独复核。

自行导入时，每行还须包含 `planHash`、`taskHash`、`id`、`arm`（`auto` 或 `fixed`）和 `attempt`（从 1 开始的正整数）。不接受额外字段、错误模型或档位、错批、错环境、重复编号、错误测试总数。后续尝试只计入重试次数。

### 3. 独立评分

```bash
node eval/paired.mjs grade --manifest tmp/paired-manifest.json --attempts tmp/attempts.jsonl --check --out tmp/paired-report.json
```

[评分模块](../eval/paired-grade.mjs) 从重建后的计划核验记录。

| 指标 | 计算方法 |
| --- | --- |
| `paired / total` | 两组首试均可判定的任务占比。未推荐、缺首试和基础设施故障分别列出，任一组缺失则整题退出成功率分母。 |
| `successRate` | 两组测试全部通过的任务数除以 paired。无补丁、任意失败或跳过均不能成功。 |
| `regressionRate` | 出现原有测试失败的任务数除以 regressionPaired。只比较两边均已执行且回归测试无跳过的题目。 |
| `wins / losses` | 只有自动路由解决、只有固定旗舰解决的题数。另报双方成功与双方失败。 |
| `delta` | (wins − losses) / paired。乘 100 得到百分点差。 |

零分母返回 `null`。退出码 2 表示输入或输出错误。`--check` 在无配对或覆盖不完整时返回 1，完整覆盖时返回 0。它只检查首试配对覆盖，无法证明质量达标。所有 `--out` 均拒绝覆盖。结果不会写进现有反馈、会话锁或调参流程。

## 公开历史回放

[verified-replay.mjs](../eval/verified-replay.mjs) 固定读取 SWE-bench Verified 的 500 个问题，统一加上修复缺陷且保持现有测试通过的英文指令。先生成全部决策，再按任务 ID 关联公开判定。输入校验使用排序后的问题对和判定对的 SHA-256。任何缺失、替换或混批都会中止。

| 放入同一目录的文件 | 固定来源 |
| --- | --- |
| `issues.jsonl` | [SWE-bench Verified 数据](https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified/tree/78f471bf655a3137b2e8a75af1501690ec009ec3/data) 的 test 分区，每行保留 instance_id 和 problem_statement |
| `haiku.json` | [Haiku 4.5](https://github.com/SWE-bench/experiments/blob/40f164d5b8f1d249bf95a6df8b74b577fd8e519d/evaluation/verified/20260217_mini-v2.0.0_claude-4-5-haiku-high/per_instance_details.json) |
| `sonnet.json` | [Sonnet 4.5](https://github.com/SWE-bench/experiments/blob/40f164d5b8f1d249bf95a6df8b74b577fd8e519d/evaluation/verified/20260217_mini-v2.0.0_claude-4-5-sonnet-high/per_instance_details.json) |
| `opus.json` | [Opus 4.5](https://github.com/SWE-bench/experiments/blob/40f164d5b8f1d249bf95a6df8b74b577fd8e519d/evaluation/verified/20260217_mini-v2.0.0_claude-4-5-opus-high/per_instance_details.json) |

如果本机已有 Polars，可在数据目录执行以下转换。Node 评测器本身没有新增运行依赖。

```python
import polars as pl
data = pl.read_parquet("test-00000-of-00001.parquet", columns=["instance_id", "problem_statement"])
with open("issues.jsonl", "x", encoding="utf-8") as out:
    out.write(data.write_ndjson())
```

回到项目根目录运行以下命令。

```bash
node eval/verified-replay.mjs tmp/verified
```

### rules-v3.2.0 的复核结果

以下保留旧版基线。当前 `rules-v3.3.0` 对同一批任务的选择和历史回放结果见[修复选模诊断与对比](repair-routing.md)。

三份提交来自 2026-02-17 的 mini-SWE-agent 2.0.0，均标记 high。当前模型目录未收录这些历史 ID，500 题均使用按模型名推断的兜底画像，全部建议 high。固定组对应公开 Opus 判定。同一题选中 Opus 时，两边复用同一条判定。

| 方案 | 解决题数 | 解决率 |
| --- | ---: | ---: |
| 自动路由 | 334 / 500 | 66.8% |
| 固定 Opus | 384 / 500 | 76.8% |
| 固定 Sonnet | 357 / 500 | 71.4% |
| 固定 Haiku | 333 / 500 | 66.6% |

自动路由选 Haiku 494 次、Sonnet 1 次、Opus 5 次。相对固定 Opus，独赢 11 题、独输 61 题、共同解决 323 题、共同未解决 105 题，差值为 −10.0 个百分点。它仅比固定 Haiku 多解决 1 题。当前实验没有重跑上游补丁，公开逐题文件只给出最终判定，首试和回归字段保留为空。这批公开结果已被查看，后续调参需另留未见任务验收。
