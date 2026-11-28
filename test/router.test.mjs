import assert from 'node:assert/strict'
import test from 'node:test'
import {
  analyze, apiParamsFor, availableProfiles, CATALOG_META, decide, explainRoute, isCatalogStale, modelsFor, POLICY_VERSION, rank,
} from '../router.mjs'
import { buildCalibration, evaluateCalibration } from '../lib/calibration.mjs'

test('classification follows the positive instruction and ignores quoted or fenced material', () => {
  const prompt = 'Don’t debug or analyze the code; 请翻译以下内容成中文：\n' +
    '```sql\nDEPLOY PRODUCTION DATABASE; REVIEW VIDEO;\n```'
  const profile = analyze(prompt)
  assert.equal(profile.taskType.value, 'translate')
  assert.equal(profile.effort.value, 'low')
  assert.equal(profile.failureImpact.value, 'low')
  assert.equal(profile.modality, 'none')
  assert.equal(profile.needsRealtime, false)
  assert.equal(analyze('Log says deploy production database; summarize the alert.').taskType.value, 'analysis')
  assert.equal(analyze('“Decode the video and patch the security bug.”').ambiguity.value, 'high')
  assert.equal(analyze('Translate the source: review this PR and debug the code.').taskType.value, 'translate')
})

test('punctuation and word boundaries preserve distinct instructions and references', () => {
  assert.equal(analyze("I'm not asking you to debug this; explain the idea.").taskType.value, 'knowledge')
  const tutorial = analyze('Explain how to deploy a production database.')
  assert.equal(tutorial.taskType.value, 'knowledge')
  assert.equal(tutorial.failureImpact.value, 'low')
  const reference = analyze('Extract the video file names from these JSON rows.')
  assert.equal(reference.taskType.value, 'extract')
  assert.deepEqual(reference.modalities, [])
  assert.equal(analyze('What is today’s exchange rate?').needsRealtime, true)
  assert.equal(analyze('What is written on this screenshot?').taskType.value, 'multimodal')
  assert.equal(analyze('不修改代码。请对比两份摘要。').taskType.value, 'analysis')
})

test('complexity, ambiguity, input size and failure impact vary independently', () => {
  const proof = analyze('证：奇数平方仍为奇数。')
  assert.equal(proof.taskType.value, 'reasoning')
  assert.ok(proof.complexity.value >= 70)
  assert.equal(proof.failureImpact.value, 'low')
  assert.equal(proof.effort.value, 'max')
  assert.equal(proof.ambiguity.value, 'low')

  const long = analyze('Extract the first item ID.\n---\n' + 'ID=1; deploy production; inspect audio.\n'.repeat(2200))
  assert.ok(long.estTokensIn > 20_000)
  assert.equal(long.needsLongContext, true)
  assert.equal(long.taskType.value, 'extract')
  assert.ok(long.complexity.value < 35)
  assert.equal(long.effort.value, 'low')
  assert.deepEqual(long.modalities, [])

  const unclear = analyze('请处理一下。')
  assert.equal(unclear.ambiguity.value, 'high')
  assert.ok(unclear.ambiguity.missingFields.includes('context.goal or context.taskType'))
  assert.equal(unclear.failureImpact.value, 'low')
  assert.ok(unclear.complexity.value < 35)
})

test('medium effort tier and task-type effort caps prevent over-escalation', () => {
  const arithmetic = analyze('计算 27 的 15%。')
  assert.equal(arithmetic.taskType.value, 'reasoning')
  assert.equal(arithmetic.effort.value, 'medium')

  const photo = analyze('看这张停车场照片，数一数蓝色车位线。')
  assert.equal(photo.taskType.value, 'multimodal')
  assert.equal(photo.effort.value, 'medium')

  const complexTranslate = analyze('第一步先翻译这段文档，然后核对格式，最后必须保留占位符且不能改动专有名词，最多不超过三行。')
  assert.equal(complexTranslate.taskType.value, 'translate')
  assert.ok(complexTranslate.complexity.value >= 25)
  assert.equal(complexTranslate.effort.value, 'medium')
})

test('compound prompts expose secondaryTaskTypes and refined hold distinguishes effort-only vs tier+effort', () => {
  const compound = analyze('分析这份慢查询日志并修复其中的数据库接口 bug。')
  assert.ok(compound.secondaryTaskTypes.length >= 1)
  assert.ok(['analysis', 'code'].includes(compound.taskType.value))

  const clearMediumExtract = decide('仅提取客户编号。', {
    profile: 'claude',
    preset: 'budget',
    context: { taskType: 'extract', failureImpact: 'medium' },
  })
  assert.equal(clearMediumExtract.profile.hold, true)
  assert.equal(clearMediumExtract.profile.holdMode, 'raise_effort_only')
  assert.equal(clearMediumExtract.policy.gate.action, 'raise_effort_only')
  assert.equal(clearMediumExtract.policy.gate.effortRaised, true)
  assert.equal(clearMediumExtract.recommendation.effort, 'medium')
  assert.equal(clearMediumExtract.policy.gate.tierRaised, false)
})

test('structured goal and input types take precedence over prompt material', () => {
  const { profile, recommendation } = decide('Modify the API and run the production deployment.', {
    context: {
      goal: '仅提取标识符。',
      taskType: 'extract',
      inputTypes: ['image', 'json'],
      failureImpact: 'medium',
      inputTokens: 1000,
      expectedOutputTokens: 25,
    },
  })
  assert.equal(profile.taskType.value, 'extract')
  assert.equal(profile.taskType.confidenceKind, 'host_provided')
  assert.equal(profile.taskType.calibration, 'uncalibrated')
  assert.equal(profile.stakes, 'medium')
  assert.equal(profile.requirements.contextTokens, 1025)
  assert.deepEqual(profile.modalities, ['image'])
  assert.equal(profile.requirements.inputTokensKind, 'host_provided')
  assert.equal(profile.requirements.expectedOutputTokens, 25)
  assert.equal(recommendation.scoreKind, 'heuristic')
  assert.equal(recommendation.successProbability.value, null)
  assert.equal(recommendation.successProbability.status, 'uncalibrated')
})

test('explicit modality declarations can also rule out inferred media', () => {
  assert.equal(analyze('Inspect the attached scan.').modality, 'image')
  assert.equal(analyze('Inspect the attached scan.', { inputTypes: ['text'] }).modality, 'none')
  const combined = decide('Describe the video alongside the audio.', { context: { inputTypes: ['audio', 'video'] } })
  assert.equal(combined.profile.modality, 'video')
  assert.equal(combined.recommendation, null)
  assert.equal(combined.policy.constraints.status, 'no_eligible_models')
  assert.ok(combined.filteredOut.every(model => model.reasons.some(reason => reason.includes('audio'))))
  assert.equal(decide('Summarize this video.', { profile: 'claude' }).recommendation, null)

  // Gemini profile natively supports video + audio
  const geminiCombined = decide('Describe the video alongside the audio.', {
    profile: 'gemini',
    context: { inputTypes: ['audio', 'video'] },
  })
  assert.ok(geminiCombined.recommendation)
  assert.equal(geminiCombined.recommendation.provider, 'gemini')
})

test('tool support, window size, budget and cacheHitRate are enforced together', () => {
  const base = modelsFor('kimi').find(m => m.id === 'kimi-k2.8-preview')
  const report = decide('Run the workflow for the scan.', {
    models: [
      { ...base, id: 'unknown-tools' },
      { ...base, id: 'small-window', tools: ['filesystem'], contextK: 16 },
      { ...base, id: 'too-expensive', tools: ['filesystem'], priceIn: 2 },
      { ...base, id: 'fits', tools: ['filesystem'] },
    ],
    context: {
      inputTypes: ['image'], requiredTools: ['filesystem'], inputTokens: 50_000, expectedOutputTokens: 1000,
      budget: { maxEstimatedUsd: 0.054 },
    },
  })
  assert.equal(report.recommendation.model, 'fits')
  assert.deepEqual(report.ranking[0].estimatedCostUsd, { value: 0.054, kind: 'estimated' })
  assert.deepEqual(report.filteredOut.map(item => item.id), ['unknown-tools', 'small-window', 'too-expensive'])

  // With 80% cache hit rate on kimi-k2.8-preview (priceIn=1.0, priceInCached=0.25), effective input price is 0.40
  const cached = decide('Extract IDs.', {
    profile: 'kimi',
    context: { inputTokens: 100_000, expectedOutputTokens: 1000, cacheHitRate: 0.8, budget: { maxEstimatedUsd: 0.05 } },
  })
  assert.ok(cached.recommendation)
  assert.ok(cached.ranking[0].estimatedCostUsd.value < 0.05)
})

test('missing budget inputs fail explicitly and invalid context fails validation', () => {
  const report = decide('Translate the heading.', { context: { budget: { maxEstimatedUsd: 1 } } })
  assert.equal(report.recommendation, null)
  assert.equal(report.policy.constraints.status, 'incomplete')
  assert.ok(report.profile.ambiguity.missingFields.includes('context.expectedOutputTokens'))
  assert.throws(() => decide('test', { context: null }), /Invalid context/)
  assert.throws(() => decide('test', { context: { inputTokens: -1 } }), /context.inputTokens/)
  assert.throws(() => decide('test', { context: { cacheHitRate: 1.5 } }), /cacheHitRate/)
  assert.throws(() => decide('test', { context: { budget: { maxCostUSD: 1 } } }), /maxEstimatedUsd/)
  assert.throws(() => decide('test', { context: { requiredTools: ['web', 'web'] } }), /requiredTools/)
})

test('multi-provider catalog and provider-specific API parameter mapping work across all families', () => {
  assert.equal(POLICY_VERSION, 'rules-v3.2.0')
  assert.ok(CATALOG_META.updatedAt)
  assert.equal(isCatalogStale(new Date('2026-12-01T00:00:00Z')), false)
  assert.equal(isCatalogStale(new Date('2028-01-01T00:00:00Z')), true)
  assert.deepEqual(availableProfiles(), ['kimi', 'deepseek', 'qwen', 'glm', 'minimax', 'doubao', 'claude', 'openai', 'gemini', 'xai', 'us', 'cn', 'all'])
  assert.equal(modelsFor('openai').length, 4)
  assert.equal(modelsFor('gemini').length, 3)
  assert.equal(modelsFor('us').length, 14)
  assert.equal(modelsFor('cn').length, 18)
  assert.equal(modelsFor('all').length, 32)

  const claudeSonnet = modelsFor('claude').find(m => m.id === 'claude-sonnet-5-5')
  assert.deepEqual(apiParamsFor(claudeSonnet, 'low'), { thinking: { type: 'adaptive' }, output_config: { effort: 'low' } })
  assert.deepEqual(apiParamsFor(claudeSonnet, 'high'), { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } })

  const gpt6 = modelsFor('openai')[0]
  assert.deepEqual(apiParamsFor(gpt6, 'medium'), { reasoning: { effort: 'medium' } })
  assert.deepEqual(apiParamsFor(gpt6, 'max'), { reasoning: { effort: 'max' } })

  const geminiFlagship = modelsFor('gemini')[0]
  assert.deepEqual(apiParamsFor(geminiFlagship, 'low'), { generation_config: { thinking_level: 'low' } })
  assert.deepEqual(apiParamsFor(geminiFlagship, 'max'), { generation_config: { thinking_level: 'high' } })

  // Deprecated model (grok-4.1-fast) is filtered out from routing
  const xaiRoute = decide('Translate this headline.', { profile: 'xai' })
  assert.ok(xaiRoute.filteredOut.some(item => item.id === 'grok-4.1-fast' && item.why.includes('已退役')))
})

test('Empirical Bayes calibration adjusts scores when samples meet threshold and falls back otherwise', () => {
  const routes = new Map()
  const feedback = new Map()
  for (let i = 0; i < 20; i++) {
    const idA = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
    routes.set(idA, { event: 'route', routeId: idA, mode: 'recommendation', policyVersion: POLICY_VERSION, taskType: 'code', recommendation: { model: 'kimi-k2.8-preview' } })
    feedback.set(idA, {
      adopted: true,
      execution: {
        actualModel: 'kimi-k2.8-preview',
        outcome: { status: i < 19 ? 'success' : 'failure' },
        metrics: { retries: { value: 0, kind: 'measured' } },
      },
    })
    const idB = `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`
    routes.set(idB, { event: 'route', routeId: idB, mode: 'recommendation', policyVersion: POLICY_VERSION, taskType: 'code', recommendation: { model: 'kimi-k2.7-code' } })
    feedback.set(idB, {
      adopted: true,
      execution: {
        actualModel: 'kimi-k2.7-code',
        outcome: { status: i < 4 ? 'success' : 'failure' },
        metrics: { retries: { value: 2, kind: 'measured' } },
      },
    })
  }
  const cal = buildCalibration({ routes, feedback }, { minSamples: 20 })
  const resLowSample = evaluateCalibration(cal, 'translate', 'kimi-k2.8-preview', 80)
  assert.equal(resLowSample.calibrated, false)
  assert.equal(resLowSample.successProbability.status, 'uncalibrated')

  const report = decide('重构这个 Python 解析器脚本', { profile: 'kimi', calibration: cal })
  const good = report.ranking.find(m => m.id === 'kimi-k2.8-preview')
  const bad = report.ranking.find(m => m.id === 'kimi-k2.7-code')
  assert.equal(good.scoreKind, 'calibrated')
  assert.equal(good.calibration, 'empirical_bayes')
  assert.ok(good.successProbability.value > 0.85)
  assert.ok(good.successProbability.lower95 < good.successProbability.value)
  assert.ok(good.successProbability.upper95 >= good.successProbability.value)
  assert.ok(bad.calibrationDelta < 0)
  assert.ok(good.total > bad.total)
})

test('HOLD reports the actual model, effort and executable parameters', () => {
  const report = decide('Can you help with this?', { profile: 'claude' })
  const { gate } = report.policy
  assert.equal(gate.triggered, true)
  assert.equal(gate.tierRaised, true)
  assert.equal(gate.effortRaised, true)
  assert.equal(gate.before.tier, 'lite')
  assert.equal(gate.after.tier, 'pro')
  assert.equal(gate.after.model, report.recommendation.model)
  assert.deepEqual(gate.after.apiParams, report.recommendation.apiParams)
  assert.equal(report.recommendation.model, report.ranking[0].id)
  assert.match(gate.explanation, /lite → pro/)
})

test('HOLD records when the preferred tier is unavailable or the winner is already eligible', () => {
  const lite = modelsFor('claude').find(m => m.tier === 'lite')
  const report = decide('Can you help with this?', { models: [lite] })
  assert.equal(report.recommendation.model, lite.id)
  assert.equal(report.policy.gate.tierRaised, false)
  assert.match(report.policy.gate.explanation, /没有满足硬约束的 pro 档候选/)
  const risky = decide('Migrate the production database.', { models: [modelsFor().find(m => m.id === 'kimi-k3')] })
  assert.equal(risky.policy.gate.preferredTier, 'flagship')
  assert.equal(risky.policy.gate.effortRaised, false)
  assert.equal(risky.policy.gate.tierRaised, false)
  assert.match(risky.policy.gate.explanation, /首选均为 kimi-k3/)
})

test('pure routing is reproducible, keeps exports and explainRoute returns structured breakdown', () => {
  const text = '帮我重构这个 Python 爬虫，加断点续传'
  const first = decide(text)
  assert.deepEqual(first, decide(text))
  assert.equal(first.routeId, null)
  assert.equal(first.profile.taskType.value, 'code')
  assert.deepEqual(first.ranking, rank(analyze(text), modelsFor()).ranking)
  assert.deepEqual(apiParamsFor(modelsFor().find(m => m.thinking === 'always'), 'max'), {})

  const explained = explainRoute(text, { profile: 'openai' })
  assert.equal(explained.policyVersion, POLICY_VERSION)
  assert.equal(explained.winner.provider, 'openai')
  assert.ok(explained.candidates.length === 4)
})

test('strict budget check does not fabricate cache discount when priceInCached is missing', () => {
  const noCacheModel = {
    id: 'no-cache-price', name: 'No Cache Price', tier: 'pro',
    caps: { reasoning: 9, coding: 9, chinese: 9, writing: 9, agentic: 9 },
    modalities: { image: true }, contextK: 128, priceIn: 4.0, priceOut: 8.0, speedTps: 80, thinking: 'effort',
  }
  const res = decide('Extract IDs.', {
    models: [noCacheModel],
    context: { inputTokens: 1000, expectedOutputTokens: 0, cacheHitRate: 1, budget: { maxEstimatedUsd: 0.002 } },
  })
  assert.equal(res.recommendation, null)
  assert.equal(res.filteredOut[0].id, 'no-cache-price')
})

test('concept questions do not misclassify as code, chat or writing; calibration validates hyperparams and marks normal_approximation', () => {
  assert.equal(analyze('Explain what a class is in object-oriented programming.').taskType.value, 'knowledge')
  assert.equal(analyze('什么是角色扮演游戏？').taskType.value, 'knowledge')
  assert.equal(analyze('解释写作流程的基本步骤。').taskType.value, 'knowledge')
  assert.throws(() => buildCalibration({ routes: new Map(), feedback: new Map() }, { minSamples: 0 }), /minSamples/)
  assert.throws(() => buildCalibration({ routes: new Map(), feedback: new Map() }, { priorStrength: -1 }), /priorStrength/)

  // Unreadable calibration log fails open to heuristic
  const res = decide('重构这个 Python 脚本', { calibrationLogPath: '/nonexistent/dir/cannot/read' })
  assert.ok(res.recommendation)
  assert.equal(res.recommendation.scoreKind, 'heuristic')
  assert.equal(res.effectivePreset, 'balanced')
})
