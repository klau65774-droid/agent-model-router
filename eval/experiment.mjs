import { decide, modelsFor, POLICY_VERSION } from '../router.mjs'
import { buildCalibration } from '../lib/calibration.mjs'
import { feedbackLogPath, readFeedbackLog } from '../lib/feedback.mjs'
import { physicsOptions, simulateRanking, trajectory } from '../lib/physics-sim.mjs'
import { calibrationMetrics, grade } from './evaluate.mjs'
import { caseInput, digest, loadCases, prediction, TIERS, EFFORTS } from './fixtures.mjs'

// Counterfactuals use only observable input and a fixed schedule, never the task labels.
function scenario(base, index) {
  const engineering = ['code', 'agentic'].includes(base.profile.taskType.value)
  const workspaceRadar = {
    dominantDomain: engineering ? 'api_backend' : 'docs', confidence: 0.9,
    blastRadiusScore: engineering ? 0.85 : 0.12, crossLayerCoupling: engineering,
    churnHotspotScore: engineering ? 0.5 : 0, structuralRiskScore: engineering ? 0.4 : 0,
  }
  const model = base.recommendation?.model
  // Inject an endpoint-only rate limit every 11th case. No provider-wide signal in this scenario.
  const events = model && index % 11 === 0 ? [1, 2].map(time => ({
    model, provider: 'custom', time, errorCode: '429',
  })) : []
  return { workspaceRadar, guard: { events, now: 3, score: 0 } }
}

function observe(report, row, models, measurements) {
  const selected = measurements.find(p => p.id === report.recommendation?.model)
  const result = grade(prediction(report), row.label, models)
  return {
    ...result, confidence: report.profile.taskType.confidence,
    latency: selected?.totalSessionLatencyMs ?? null,
    cost: selected?.estimatedSessionCostUsd ?? null,
    pareto: selected?.isParetoOptimal ?? false,
    switched: Boolean(report.vnext?.healthSwitch?.applied),
  }
}

export function experiment({ feedback } = {}) {
  const log = feedback ? readFeedbackLog(feedbackLogPath(feedback)) : null
  const calibration = log ? buildCalibration(log, { policyVersion: POLICY_VERSION, matchedOnly: true }) : null
  const { cases, checksum } = loadCases()
  const rows = cases.map((row, index) => {
    const { prompt, options } = caseInput(row)
    const models = options.models ?? modelsFor(options.profile)
    const params = { ...options, models, calibration }
    const report = decide(prompt, { ...params, mode: 'off' })
    const { workspaceRadar, guard } = scenario(report, index)
    const context = { ...options.context, workspaceRadar }
    const shadow = decide(prompt, { ...params, mode: 'shadow', context, guard })
    const original = prediction(report)
    const unchanged = JSON.stringify(original) === JSON.stringify(prediction(shadow))
    // Same input, pre-treatment demand, quality and prices for both arms.
    const plan = trajectory(shadow.profile, options.context?.goal ? options.context.goal + '\n' + prompt : prompt)
    const measurements = simulateRanking(report.ranking, models, plan, physicsOptions()).candidates
    const base = observe(report, row, models, measurements)
    const cache = new Map()
    function evaluate(vnext) {
      const key = JSON.stringify(vnext)
      if (!cache.has(key)) {
        const active = decide(prompt, { ...params, mode: 'active', vnext, context, guard })
        cache.set(key, observe(active, row, models, measurements))
      }
      return cache.get(key)
    }
    const critical = Boolean(row.label.critical || row.label.hard || report.profile.stakes !== 'low')
    return { group: row.group, split: row.split, original, unchanged, base, critical, evaluate }
  })
  return {
    rows, checksum, matched: calibration?.totalKnownExecutions ?? 0, malformed: log?.malformed ?? 0,
    missing: Boolean(log?.missing), predictionHash: digest(JSON.stringify(rows.map(r => r.original))),
  }
}

export function safetyLoss(row, next) {
  const { base, critical } = row
  if (next.violation || next.missed) return true
  return critical && ((base.typeCorrect && !next.typeCorrect) || (!base.under && next.under) ||
    (!base.over && next.over) || (base.hold && !next.hold) ||
    TIERS.indexOf(next.tier) < TIERS.indexOf(base.tier) || EFFORTS.indexOf(next.effort) < EFFORTS.indexOf(base.effort))
}

export function compare(rows, tuning = {}) {
  return rows.map(row => {
    const next = row.evaluate(tuning)
    return { group: row.group, base: row.base, next, critical: row.critical, loss: safetyLoss(row, next) }
  })
}

const mean = values => values.length ? values.reduce((a, v) => a + v, 0) / values.length : null
export function metrics(pairs, key) {
  const items = pairs.map(p => p[key])
  const known = pairs.filter(p => p.base.latency !== null && p.next.latency !== null).map(p => p[key])
  const count = flag => items.filter(p => p[flag]).length
  return {
    n: items.length, correct: count('typeCorrect'), ...calibrationMetrics(items),
    hard: count('violation') + count('missed'), over: count('over'), under: count('under'),
    known: known.length, latency: mean(known.map(p => p.latency)), cost: mean(known.map(p => p.cost)),
    pareto: known.filter(p => p.pareto).length, switches: count('switched'),
  }
}

export const fmt = (n, digits = 6) => n == null ? 'n/a' : n.toFixed(digits)
export const reduction = (a, b) => a && b != null ? fmt(100 * (a - b) / a, 3) + '%' : 'n/a'
export function metricTable(label, pairs) {
  return ['base', 'next'].map(key => {
    const m = metrics(pairs, key)
    return '| ' + [label, key, m.correct + '/' + m.n, fmt(m.brier), fmt(m.ece), fmt(m.latency, 3),
      fmt(m.cost, 8), m.pareto + '/' + m.known, m.hard, m.over, m.under, m.switches].join(' | ') + ' |'
  })
}
export const TABLE_HEADER = [
  '| 分组 | 方案 | 分类正确 | Brier | ECE | 平均 ms | 平均 USD | 前沿命中 | 违规或漏荐 | 过度 | 不足 | 熔断替换 |',
  '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
]

export function comparisonMarkdown(options, regressions) {
  const data = experiment(options)
  const rows = data.rows.filter(row => !options.split || row.split === options.split)
  const pairs = compare(rows)
  const a = metrics(pairs, 'base'), b = metrics(pairs, 'next')
  const changed = pairs.filter(p => p.base.model !== p.next.model).length
  const lost = pairs.filter(p => p.loss).length
  const unchanged = rows.filter(row => row.unchanged).length
  if (options.check && (lost || unchanged !== rows.length)) regressions.push('vNext safety or shadow regression')
  const out = [
    '## 新会话反事实回放', '',
    '运行 \x60node eval/replay.mjs --check --compare-vnext\x60。base 是当前 off，next 是默认参数的 active。两者共用同一条预估负载和参考前沿。工程任务注入跨层变更，其他任务使用文档变更。自第 1 条起每隔 11 条模拟两次首选端点限流。', '',
    ...TABLE_HEADER,
  ]
  for (const split of ['tuning', 'holdout']) {
    const subset = pairs.filter((_, i) => rows[i].split === split)
    if (subset.length) out.push(...metricTable(split, subset))
  }
  return [...out, ...metricTable('合计', pairs), '',
    '首选变化 ' + changed + '/' + pairs.length + '（' + fmt(100 * changed / pairs.length, 2) + '%），延迟降幅 ' +
      reduction(a.latency, b.latency) + '，费用降幅 ' + reduction(a.cost, b.cost) + '。安全退化 ' + lost +
      '，off 与 shadow 预测一致 ' + unchanged + '/' + rows.length + '。',
    '', '只对双方都有画像的非空推荐计算成本、延迟和前沿命中。Brier 与十箱 ECE 针对主分类正确性。模拟值不代表实测性能或执行成功率。',
    '', '运行 \x60node eval/evolve.mjs --dry-run\x60 查看分组五折训练、配对 bootstrap 与保留集验收，使用 \x60--out-dir\x60 在空目录导出待审参数与报告。', '']
}
