import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compare, experiment, fmt, metrics, metricTable, reduction, TABLE_HEADER } from './experiment.mjs'

const GRID = {
  qualityShift: [-0.08, -0.04, 0, 0.04, 0.08],
  maxPhysicsPenalty: [0, 2, 4, 6, 8, 10],
  temperature: [0.7, 0.85, 1, 1.15, 1.3],
}
const INITIAL = { qualityShift: 0, maxPhysicsPenalty: 6, temperature: 1 }
const FOLDS = 5
const BOOTSTRAPS = 2000

export function randomGenerator(seed) {
  let x = seed >>> 0
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    return x / 0x100000000
  }
}

function foldAssignments(rows, rng) {
  const groups = [...new Set(rows.map(r => r.group))]
  for (let i = groups.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[groups[i], groups[j]] = [groups[j], groups[i]]
  }
  return new Map(groups.map((g, i) => [g, i % FOLDS]))
}

function utility(m) {
  return m.correct / m.n - 0.5 * m.brier - 0.4 * m.ece - 0.12 * (m.over + m.under) / m.n
    - 0.04 * Math.log1p((m.latency ?? 0) / 60000) - 0.04 * Math.log1p((m.cost ?? 0) / 0.1)
}

function improvement(pairs) {
  return utility(metrics(pairs, 'next')) - utility(metrics(pairs, 'base'))
}

function train(rows) {
  let best = { ...INITIAL }
  let score = -Infinity
  for (let pass = 0; pass < 3; pass++) {
    const start = score
    for (const [axis, values] of Object.entries(GRID)) {
      for (const value of [best[axis], ...values]) {
        const candidate = { ...best, [axis]: value }
        const pairs = compare(rows, candidate)
        if (pairs.some(p => p.loss)) continue
        const gain = improvement(pairs)
        if (gain > score + 1e-12) { best = candidate; score = gain }
      }
    }
    if (start === score) break
  }
  return best
}

// Resample semantic groups, keeping both arms together and recomputing non-additive ECE.
export function bootstrap(pairs, rng) {
  const byGroup = new Map()
  for (const pair of pairs) {
    if (!byGroup.has(pair.group)) byGroup.set(pair.group, [])
    byGroup.get(pair.group).push(pair)
  }
  const groups = [...byGroup.values()]
  const values = []
  for (let b = 0; b < BOOTSTRAPS; b++) {
    const sample = []
    for (let i = 0; i < groups.length; i++) sample.push(...groups[Math.floor(rng() * groups.length)])
    values.push(improvement(sample))
  }
  values.sort((a, b) => a - b)
  return [values[Math.floor(0.025 * values.length)], values[Math.ceil(0.975 * values.length) - 1]]
}

export function evolve({ seed = 20261212, feedback } = {}) {
  const data = experiment({ feedback })
  const tuning = data.rows.filter(row => row.split === 'tuning')
  const holdout = data.rows.filter(row => row.split === 'holdout')
  const rng = randomGenerator(seed)
  const assignments = foldAssignments(tuning, rng)
  const oof = [], folds = [], tables = []
  for (let i = 0; i < FOLDS; i++) {
    const params = train(tuning.filter(r => assignments.get(r.group) !== i))
    const valid = compare(tuning.filter(r => assignments.get(r.group) === i), params)
    oof.push(...valid)
    folds.push(params)
    tables.push(...metricTable('Fold ' + (i + 1), valid))
  }
  const interval = bootstrap(oof, rng)
  const params = train(tuning)
  const test = compare(holdout, params)
  const combined = [...compare(tuning, params), ...test]
  const losses = arr => arr.filter(p => p.loss).length
  const valid = interval[0] > 0 && !losses(oof) && !losses(combined) && improvement(test) >= 0 && !data.missing
  const patch = {
    schemaVersion: 1, seed, fixtureSha256: data.checksum, valid, reviewRequired: true,
    vnext: { mode: 'active', ...params },
  }
  const a = metrics(oof, 'base'), b = metrics(oof, 'next')
  const report = [
    '# 离线参数候选评审', '',
    '种子 ' + seed + '。调参集按语义组五折，折内只使用训练组。保留集只在全部调参组重新拟合后验收一次。',
    '反馈作为独立历史校准先验，当前策略同模型已知执行 ' + data.matched + ' 条，损坏 ' + data.malformed +
      ' 条，指定日志缺失 ' + Number(data.missing) + '。不把执行结果当作分类标签。', '',
    ...TABLE_HEADER, ...tables, ...metricTable('OOF', oof), ...metricTable('holdout', test), '',
    'OOF 预估延迟降幅 ' + reduction(a.latency, b.latency) + '，预估成本降幅 ' + reduction(a.cost, b.cost) + '。',
    'OOF 效用差 ' + fmt(improvement(oof), 8) + '，按语义组配对 bootstrap ' + BOOTSTRAPS +
      ' 次，95% CI [' + interval.map(n => fmt(n, 8)).join(', ') + ']。保留集效用差 ' + fmt(improvement(test), 8) + '。',
    '关键切片覆盖 ' + combined.filter(p => p.critical).length + ' 条，OOF 退化 ' + losses(oof) +
      ' 条，重拟合后全量退化 ' + losses(combined) + ' 条。', '',
    '结论为 ' + (valid ? '有效候选，仍须人工评审。' : '拒绝候选，不建议应用。') +
      ' 要求 OOF 区间下界大于零、保留集效用不下降、各切片无新增硬违规、漏荐或关键任务退化。', '',
    '## 坐标上升', '',
    '| 训练范围 | qualityShift | maxPhysicsPenalty | temperature |',
    '| --- | ---: | ---: | ---: |',
    ...[INITIAL, ...folds, params].map((p, i) => '| ' + [i === 0 ? '默认' : i > FOLDS ? '重拟合' : 'Fold ' + i, ...Object.values(p)].join(' | ') + ' |'),
    '', '搜索网格 ' + JSON.stringify(GRID) + '，至多三轮。温度仅缩放分类置信度，历史成功率仍由贝叶斯后验计算。',
    '效用 = 分类准确率 − 0.5 Brier − 0.4 ECE − 0.12 (过度 + 不足)/样本数 − 0.04 ln(1 + 平均毫秒/60000) − 0.04 ln(1 + 平均美元/0.1)。',
    '', '## 证据限制', '',
    '样例为合成规则回归，分类已接近饱和。十箱 ECE 与 Brier 衡量主分类正确性。温度可能放大样本外误判的置信度。',
    '成本和延迟来自相同仿真负载，排除任一侧缺画像或无推荐的记录。限流与雷达为模拟场景。区间反映固定折外预测的抽样差异，无法证明线上收益。未自动部署。',
    '',
  ].join('\n')
  return { patch, report }
}

function parse(args) {
  const opts = {}
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (flag === '--dry-run') { opts.dry = true; continue }
    if (!['--seed', '--out-dir', '--feedback'].includes(flag) || !args[i + 1] || args[i + 1].startsWith('--')) {
      throw new Error('Invalid arguments')
    }
    opts[flag.slice(2)] = args[++i]
  }
  if (opts.seed !== undefined) {
    opts.seed = Number(opts.seed)
    if (!Number.isInteger(opts.seed) || opts.seed < 0 || opts.seed > 0xffffffff) throw new Error('Invalid seed')
  }
  return opts
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parse(process.argv.slice(2))
    const { patch, report } = evolve(options)
    const json = JSON.stringify(patch, null, 2) + '\n'
    if (!options.dry && options['out-dir']) {
      const dir = resolve(options['out-dir'])
      mkdirSync(dir, { recursive: true })
      const products = [['candidate-tuning-patch.json', json], ['evolution-report.md', report]]
      if (products.some(([name]) => existsSync(join(dir, name)))) throw new Error()
      for (const [name, contents] of products) writeFileSync(join(dir, name), contents, { flag: 'wx', mode: 0o600 })
    }
    process.stdout.write(json + '\n' + report)
  } catch {
    console.error('Evolution failed. Check arguments, inputs and output directory. Existing results are never overwritten.')
    process.exitCode = 1
  }
}
