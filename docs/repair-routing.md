# 修复任务选模诊断与对比

**rules-v3.3.0 只调整新会话的代码修复选模。** 同一份 489 题清单中，轻量模型从 483 次降到 164 次。公开历史回放多解决了 17/500 题和 9/300 题，公开费用合计也各上升了约七成。两组均未显示出在同样模型配比下稳定优于随机分配的证据。

## 为何旧版会集中选轻量

旧策略 `rules-v3.2.0` 在 `active + balanced` 下使用 52% 质量、33% 费用、15% 速度的加权分。489 道修复请求都有明确代码指令，均判为 code、high、低失败影响，其中 402 题的复杂度为 42。high 调整思考建议与估价，只有 max 会直接切换到质量优先预设。没有实际执行反馈参与本次校准。

| 当前目录候选 | 平均质量分 | 平均省钱分 | 平均速度分 | 会话平均扣分 | 旧版平均综合分 |
| --- | ---: | ---: | ---: | ---: | ---: |
| GPT-6 Luna | 61.949 | 72 | 100 | 0 | 71.012 |
| GPT-6.1 Terra | 81 | 39 | 61 | 0 | 64.487 |
| GPT-6.2 Astra | 99.996 | 9 | 33 | 1.745 | 57.953 |

按已舍入的分项近似计算，Luna 对旗舰的质量劣势约 19.78 分，价格和速度优势分别约 20.79 和 10.05 分。原始加权总分用未舍入的分项计算。HOLD 处理前 489 次均由轻量模型领先，之后 6 次因歧义提档。

以下对照每次从原始输入开始，只改变指定因素。数字依次为轻量、中档、旗舰的选中次数。

| 旧版对照 | 正式目录 489 题 | 历史模型 500 题 |
| --- | ---: | ---: |
| 原始配置 | 483 / 6 / 0 | 494 / 1 / 5 |
| 统一成中档价格 | 0 / 0 / 489 | 0 / 0 / 500 |
| 统一成中档速度 | 475 / 14 / 0 | 0 / 0 / 500 |
| 取消会话仿真扣分 | 483 / 6 / 0 | 494 / 1 / 5 |
| 使用 quality 预设 | 0 / 0 / 489 | 0 / 0 / 500 |
| 移除统一修复指令 | 141 / 348 / 0 | 144 / 354 / 2 |

移除指令后，489 题仅剩 118 题识别为代码任务，HOLD 从 6 次升至 348 次。题面本身可能只描述现象。删除任务目标会改变分类语义，因此正式对比保留相同的修复指令。

## 新规则与范围

1. [提取修复信号](../lib/task-profile.mjs)。要求存在修复动作和故障、复现、跨组件风险或失败影响等证据。忽略引用、代码围栏中的内容及常见否定、教程、外观修改。宿主指定 goal 时只从 goal 判断。匹配仍是启发式，隐含故障或复杂语法可能漏判。
2. [计算质量要求](../router.mjs)。仅作用于 `active` 下 `balanced` 的 code/high 新会话。先执行硬过滤和普通计分，再检查原首选。以质量分加上按权重换算的反馈校准分作为比较依据，截断到 0 至 100。普通故障要求最佳可行候选的 75%，多种证据或系统性风险、明确影响要求 90%。这些比例不表示任务成功概率。
3. 原首选达标时维持原顺序。出现缺口时，达标组排在前面。普通故障对超过目标的启发式质量贡献减半，保留完整反馈、价格、速度与会话惩罚。高风险沿用达标组的原始分数。后续仍应用 HOLD、安全档位和同档健康替换。总分需结合达标分组理解。
4. 会话锁、明确的预算和工具要求、思考档位策略、其他预设均保持原有语义。`off` 保持原排序，默认 `shadow` 的实际推荐沿用原逻辑，`vnext.projectedWinner` 展示预测。版本隔离使旧反馈仍可统计，但不自动进入新版本的日志校准。新计划应重新生成。

```bash
node router.mjs explain "修复解析器在空行时崩溃的问题。" --mode active --preset balanced --allowed-models gpt-6-luna,gpt-6.1-terra,gpt-6.2-astra
node eval/repair-diagnostics.mjs tmp/verified
node eval/verified-replay.mjs tmp/verified
```

[诊断命令](../eval/repair-diagnostics.mjs)读取 [配对清单](paired-evaluation.md) `paired-manifest.json` 和 `issues.jsonl`。清单的候选及顺序与上方一致，题号是问题集的子集，prompt 为 `Fix the bug in this repository and keep existing tests passing.` 加两个换行和原始问题。诊断不读取历史判定。回放命令另需三份固定版本的模型结果。

## 前后对比

| 输入与可用模型 | 旧版轻 / 中 / 旗 | 新版轻 / 中 / 旗 | 旧版解决 | 新版解决 | 变化 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 当前 GPT 目录，489 题 | 483 / 6 / 0 | 164 / 223 / 102 | 未执行 | 未执行 | 320 次选择改变 |
| Verified，Claude 4.5 | 494 / 1 / 5 | 169 / 224 / 107 | 334 / 500 | 351 / 500 | +3.40 个百分点 |
| Multilingual，Claude 4.5 | 296 / 1 / 3 | 80 / 122 / 98 | 194 / 300 | 203 / 300 | +3.00 个百分点 |

489 道题是从 Verified 排除 11 道无回归测试的题目后的子集。全部匹配当前目录，两版均建议 high，只生成了决策计划。后两行分别按 Haiku、Sonnet、Opus 的公开逐题结果查表，均使用历史模型兜底画像，不能推断当前 GPT 模型的实测成功率。两版在每道题上的思考建议都相同。

| 历史回放 | 新增解决 / 原可解变失败 | 固定 Sonnet | 固定 Opus | 旧版 → 新版 cost 合计 | 相对固定 Opus 的 cost |
| --- | ---: | ---: | ---: | ---: | ---: |
| Verified | 27 / 10 | 357 / 500 | 384 / 500 | 168.10 → 288.24 | −23.53% |
| Multilingual | 24 / 15 | 201 / 300 | 212 / 300 | 114.62 → 199.99 | −20.03% |

cost 取各提交逐题记录的同名字段，相对旧版分别上升 71.47% 和 74.47%，不对应此次调用账单。公开记录不足以拆分补丁回归率。新版未追平固定旗舰。维持新版模型次数，随机打乱任务对应关系 10,000 次，平均解决 354.70 和 202.76 题，中央 95% 区间分别为 347–363 和 195–210。两次实际回放均落在区间内。该对照保持模型次数，实际费用也会随任务变动。

[Verified 原始数据与三个历史提交](paired-evaluation.md)已在旧版评估时使用。独立复核使用 [Multilingual 原始数据](https://huggingface.co/datasets/SWE-bench/SWE-bench_Multilingual/tree/846e647b9f33c0b51b739d005d13d85493c9af09/data)，包含另外 41 个仓库的 300 题。两组无共同仓库、题号或完全重复的问题。Multilingual 的 [Haiku](https://github.com/SWE-bench/experiments/blob/40f164d5b8f1d249bf95a6df8b74b577fd8e519d/evaluation/multilingual/20260213_mini-v2.0.0a0_claude-4-5-haiku/per_instance_details.json)、[Sonnet](https://github.com/SWE-bench/experiments/blob/40f164d5b8f1d249bf95a6df8b74b577fd8e519d/evaluation/multilingual/20260213_mini-v2.0.0a0_claude-4-5-sonnet/per_instance_details.json)、[Opus](https://github.com/SWE-bench/experiments/blob/40f164d5b8f1d249bf95a6df8b74b577fd8e519d/evaluation/multilingual/20260213_mini-v2.0.0a0_claude-4-5-opus/per_instance_details.json) 均由 mini-SWE-agent 2.0.0a0 产生，元数据未列出思考档位。两组均只比较选模，在逐题选模完成后才关联成败。
