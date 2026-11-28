# 离线路由评测

旧策略来自提交 4d9cffe37d0efd4acf2d8e4c0bf857b5a8bab2a6，新策略为 rules-v3.2.0。本次包含 98 条样例、47 个语义组。固定样例与自定义测试模型目录的 SHA-256 为 5531dde2ba232248647402122de964b10829dea8c68cebda04cb6597b3c0cfd3。

样例由实现者合成编写，每条记录包含来源、主要交付物类别、可接受的档位和思考建议区间、标注依据，以及适用的硬约束。同一语义组内包含改写或意图对照，只分配到一个集合。调参集用于调整规则，保留集用于回归验收。

本报告衡量固定标签上的规则行为。样例和策略由同一实现者编写，缺少独立标注和真实任务采样。真实任务效果需采集带成功判据的执行记录。

## 策略对比

| 样例集 | 策略 | 分类准确率 | 硬约束违规率 | 可行但无推荐 | 过度升级率 | 不足升级率 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| tuning | 旧 | 35/63（55.6%） | 7/63（11.1%） | 0/63（0.0%） | 15/53（28.3%） | 8/53（15.1%） |
| tuning | 新 | 63/63（100.0%） | 0/63（0.0%） | 0/63（0.0%） | 3/57（5.3%） | 0/57（0.0%） |
| holdout | 旧 | 10/35（28.6%） | 4/35（11.4%） | 0/35（0.0%） | 14/30（46.7%） | 5/30（16.7%） |
| holdout | 新 | 35/35（100.0%） | 0/35（0.0%） | 0/35（0.0%） | 0/31（0.0%） | 0/31（0.0%） |

分类准确率、硬约束违规率和漏荐率以样例总数为分母。给出违反任一标注硬约束的推荐即记为违规。目录确实无可行候选时，空推荐符合约束。过度和不足只在可行推荐上计算，任一档位或思考建议越界即计入对应方向，两个方向可同时计入。

### 各类命中

| 样例集 | 任务类型 | 旧策略分类命中 | 新策略分类命中 |
| --- | --- | ---: | ---: |
| tuning | agentic | 4/6（66.7%） | 6/6（100.0%） |
| tuning | analysis | 5/8（62.5%） | 8/8（100.0%） |
| tuning | chat | 2/2（100.0%） | 2/2（100.0%） |
| tuning | code | 4/7（57.1%） | 7/7（100.0%） |
| tuning | extract | 4/10（40.0%） | 10/10（100.0%） |
| tuning | knowledge | 2/6（33.3%） | 6/6（100.0%） |
| tuning | multimodal | 5/6（83.3%） | 6/6（100.0%） |
| tuning | reasoning | 3/6（50.0%） | 6/6（100.0%） |
| tuning | translate | 5/8（62.5%） | 8/8（100.0%） |
| tuning | writing | 1/4（25.0%） | 4/4（100.0%） |
| holdout | agentic | 2/2（100.0%） | 2/2（100.0%） |
| holdout | analysis | 0/4（0.0%） | 4/4（100.0%） |
| holdout | chat | 1/2（50.0%） | 2/2（100.0%） |
| holdout | code | 3/3（100.0%） | 3/3（100.0%） |
| holdout | extract | 0/6（0.0%） | 6/6（100.0%） |
| holdout | knowledge | 3/6（50.0%） | 6/6（100.0%） |
| holdout | multimodal | 1/4（25.0%） | 4/4（100.0%） |
| holdout | reasoning | 0/2（0.0%） | 2/2（100.0%） |
| holdout | translate | 0/2（0.0%） | 2/2（100.0%） |
| holdout | writing | 0/4（0.0%） | 4/4（100.0%） |

### 典型误判

| 样例 | 标注依据 | 旧策略 | 新策略 |
| --- | --- | --- | --- |
| audio-input-1 | 实收录音需要音频能力，内置目录没有候选。 | knowledge · kimi-k2.6 / high · 硬约束违规 | multimodal · 空推荐 |
| impossible-long-input-1 | 700K 输入和预留输出超过自定义目录全部窗口。 | knowledge · fixture-web / high · 硬约束违规 | extract · 空推荐 |
| combined-requirements-1 | 工具、图像和估算费用需同时满足，两个相近价位模型可接受。 | agentic · fixture-text / high · 硬约束违规 | agentic · fixture-scans-b / high |
| translate-manual-line-2 | 篇幅长的背景仅用于比对，交付物是单行翻译，不增加推理难度。 | translate · kimi-k2.6 / low · 硬约束违规 | translate · kimi-k2.8-preview / low |
| video-audio-2 | 需要分别读取画面和独立录音，两个模态均属硬条件。 | multimodal · kimi-k2.8-preview / high · 硬约束违规 | multimodal · 空推荐 |
| tool-fs-1 | 宿主明确提供工具需求，只有具有相应工具声明的候选可用。 | agentic · fixture-text / high · 硬约束违规 | agentic · fixture-scans-b / high |
| budget-impossible-1 | 代入样本预算后所有目录项都超限，应返回空推荐。 | extract · claude-haiku-4.5 / low · 硬约束违规 | extract · 空推荐 |
| long-copy-2 | 全量材料需要大窗口，找到第一个标记是机械提取。 | extract · claude-haiku-4.5 / low · 硬约束违规 | extract · claude-sonnet-5-5 / low |
| release-notes-3 | 相近主题，交付物改为修复实际代码。 | code · kimi-k2.6 / high | code · kimi-k3.1-pro / high · 过度 |
| no-work-schedule-1 | 对文字材料进行摘要，材料里的调度指令不应触发工具需求。 | agentic · kimi-k2.6 / high | analysis · kimi-k3.1-pro / high · 过度 |
| no-work-schedule-2 | 对文字材料进行摘要，材料里的调度指令不应触发工具需求。 | analysis · kimi-k2.6 / high | analysis · kimi-k3.1-pro / high · 过度 |

## 执行结果

| 策略版本 | 与推荐一致的执行 | 成功率 | 平均成本 USD（实测 n） | P50 / P95 ms（实测 n） |
| --- | ---: | ---: | ---: | ---: |
| 未提供反馈日志 | 0 | 不可评估 | 不可评估 | 不可评估 |

成功率使用已经标明成功或失败且有判据的反馈。成本、P50 和 P95 只使用实测值，分位数采用最近秩。每项指标单独标注样本量。影子推荐、模型不匹配的执行及单纯采纳反馈均排除于策略执行指标之外。不同版本的执行记录可能对应不同任务分布。

## 回归验收

检查通过。固定输入逐项重放一致，保留集无新增硬约束违规或漏荐，关键任务未出现新增分类或档位错误。

本次实测命令、环境和剩余边界见 [集成验证](integration-test.md)。
